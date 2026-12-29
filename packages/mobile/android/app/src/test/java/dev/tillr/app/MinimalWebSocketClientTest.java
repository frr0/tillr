package dev.tillr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class MinimalWebSocketClientTest {

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    @Test
    public void handshakeFragmentedTextInterleavedPingPongAndClose() throws Exception {
        final AtomicReference<Throwable> serverError = new AtomicReference<>();
        final AtomicReference<String> receivedPong = new AtomicReference<>();
        final AtomicReference<Boolean> pongMasked = new AtomicReference<>(false);
        final AtomicReference<Boolean> closeMasked = new AtomicReference<>(false);
        final AtomicReference<String> upgradePath = new AtomicReference<>();

        final List<String> messages = Collections.synchronizedList(new ArrayList<>());
        final AtomicInteger openCount = new AtomicInteger(0);
        final AtomicInteger closeCode = new AtomicInteger(-1);
        final AtomicReference<Throwable> clientError = new AtomicReference<>();
        final CountDownLatch clientDone = new CountDownLatch(1);

        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(5000);
            int port = server.getLocalPort();

            Thread serverThread = new Thread(() -> {
                try (Socket conn = server.accept()) {
                    conn.setSoTimeout(5000);
                    InputStream in = new BufferedInputStream(conn.getInputStream());
                    OutputStream out = conn.getOutputStream();

                    // Read HTTP Upgrade request
                    String req = readHeaders(in);
                    String[] lines = req.split("\r\n");
                    upgradePath.set(lines[0]);

                    String wsKey = null;
                    for (String line : lines) {
                        if (line.toLowerCase().startsWith("sec-websocket-key:")) {
                            wsKey = line.substring(line.indexOf(':') + 1).trim();
                        }
                    }
                    if (wsKey == null || wsKey.isEmpty()) {
                        throw new IOException("Missing Sec-WebSocket-Key");
                    }

                    MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
                    String accept = Base64.getEncoder().encodeToString(
                            sha1.digest((wsKey + WS_GUID).getBytes(StandardCharsets.UTF_8))
                    );

                    String response = "HTTP/1.1 101 Switching Protocols\r\n"
                            + "Upgrade: websocket\r\n"
                            + "Connection: Upgrade\r\n"
                            + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                    out.write(response.getBytes(StandardCharsets.UTF_8));
                    out.flush();

                    // 1) Send fragmented text frame part 1 ("hel", FIN=0, opcode=0x1)
                    sendServerFrame(out, false, 0x1, "hel".getBytes(StandardCharsets.UTF_8));

                    // 2) Interleave server PING ("ping", FIN=1, opcode=0x9)
                    sendServerFrame(out, true, 0x9, "ping".getBytes(StandardCharsets.UTF_8));

                    // Verify client replies with a MASKED PONG echoing "ping"
                    ClientFrame pong = readClientFrame(in);
                    assertEquals(0xA, pong.opcode);
                    pongMasked.set(pong.masked);
                    receivedPong.set(new String(pong.payload, StandardCharsets.UTF_8));

                    // 3) Finish fragmented text frame ("lo", FIN=1, opcode=0x0)
                    sendServerFrame(out, true, 0x0, "lo".getBytes(StandardCharsets.UTF_8));

                    // 4) Send server CLOSE (code 1000)
                    byte[] closePayload = new byte[]{0x03, (byte) 0xE8};
                    sendServerFrame(out, true, 0x8, closePayload);

                    // Verify client replies with a MASKED CLOSE frame
                    ClientFrame closeFrame = readClientFrame(in);
                    assertEquals(0x8, closeFrame.opcode);
                    closeMasked.set(closeFrame.masked);
                } catch (Throwable t) {
                    serverError.set(t);
                }
            }, "test-ws-server");
            serverThread.start();

            MinimalWebSocketClient client = new MinimalWebSocketClient(
                    "127.0.0.1",
                    port,
                    "http",
                    false,
                    "/api/notifications/stream?ticket=abc123",
                    new MinimalWebSocketClient.Listener() {
                        @Override
                        public void onOpen() {
                            openCount.incrementAndGet();
                        }

                        @Override
                        public void onMessage(String text) {
                            messages.add(text);
                        }

                        @Override
                        public void onClose(int code, String reason) {
                            closeCode.set(code);
                            clientDone.countDown();
                        }

                        @Override
                        public void onError(Throwable error) {
                            clientError.set(error);
                        }
                    }
            );

            Thread clientThread = new Thread(client::connectAndRun, "test-ws-client");
            clientThread.start();

            assertTrue("Client did not finish in time", clientDone.await(5, TimeUnit.SECONDS));
            serverThread.join(5000);
            clientThread.join(5000);

            // Calling close() again after completion must be a safe no-op
            client.close();

            assertNull("Server error: " + serverError.get(), serverError.get());
            assertNull("Client error: " + clientError.get(), clientError.get());
            assertEquals("GET /api/notifications/stream?ticket=abc123 HTTP/1.1", upgradePath.get());
            assertEquals(1, openCount.get());
            assertTrue("Client PONG must be masked", pongMasked.get());
            assertEquals("ping", receivedPong.get());
            assertEquals(Collections.singletonList("hello"), messages);
            assertTrue("Client CLOSE must be masked", closeMasked.get());
            assertEquals(1000, closeCode.get());
        }
    }

    private static final class ClientFrame {
        final int opcode;
        final boolean masked;
        final byte[] payload;

        ClientFrame(int opcode, boolean masked, byte[] payload) {
            this.opcode = opcode;
            this.masked = masked;
            this.payload = payload;
        }
    }

    private static String readHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int matched = 0;
        while (true) {
            int b = in.read();
            if (b == -1) throw new EOFException("EOF reading headers");
            buf.write(b);
            if ((matched == 0 || matched == 2) && b == '\r') matched++;
            else if ((matched == 1 || matched == 3) && b == '\n') {
                matched++;
                if (matched == 4) return new String(buf.toByteArray(), StandardCharsets.UTF_8);
            } else if (b == '\r') matched = 1;
            else matched = 0;
        }
    }

    private static void sendServerFrame(OutputStream out, boolean fin, int opcode, byte[] payload)
            throws IOException {
        out.write((fin ? 0x80 : 0x00) | (opcode & 0x0F));
        out.write(payload.length & 0x7F);
        out.write(payload);
        out.flush();
    }

    private static ClientFrame readClientFrame(InputStream in) throws IOException {
        int b0 = in.read();
        int b1 = in.read();
        if (b0 == -1 || b1 == -1) throw new EOFException("EOF reading client frame");
        int opcode = b0 & 0x0F;
        boolean masked = (b1 & 0x80) != 0;
        int len = b1 & 0x7F;
        byte[] mask = masked ? readExact(in, 4) : null;
        byte[] payload = readExact(in, len);
        if (masked) {
            for (int i = 0; i < payload.length; i++) {
                payload[i] ^= mask[i & 3];
            }
        }
        return new ClientFrame(opcode, masked, payload);
    }

    private static byte[] readExact(InputStream in, int length) throws IOException {
        byte[] buf = new byte[length];
        int off = 0;
        while (off < length) {
            int n = in.read(buf, off, length - off);
            if (n == -1) throw new EOFException("EOF reading payload");
            off += n;
        }
        return buf;
    }
}
