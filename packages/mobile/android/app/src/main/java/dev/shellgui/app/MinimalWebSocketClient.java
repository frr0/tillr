package dev.shellgui.app;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Minimal, zero-dependency RFC 6455 WebSocket client over java.net.Socket.
 * Designed for text-based notification streams over ws:// inside Tailscale/localhost.
 */
public class MinimalWebSocketClient implements Closeable {

    public interface Listener {
        void onOpen();
        void onMessage(String text);
        void onClose(int code, String reason);
        void onError(Throwable error);
    }

    private static final Charset UTF_8 = Charset.forName("UTF-8");
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final char[] BASE64_CHARS =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int SO_TIMEOUT_MS = 45_000;
    private static final long PING_INTERVAL_SEC = 25L;
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final int MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
    private static final int MAX_CONTROL_BYTES = 125;

    private static final int OPCODE_CONT = 0x0;
    private static final int OPCODE_TEXT = 0x1;
    private static final int OPCODE_BINARY = 0x2;
    private static final int OPCODE_CLOSE = 0x8;
    private static final int OPCODE_PING = 0x9;
    private static final int OPCODE_PONG = 0xA;

    private final String host;
    private final int port;
    private final String pathAndQuery;
    private final Listener listener;
    private final SecureRandom random = new SecureRandom();
    private final Object writeLock = new Object();
    private final AtomicBoolean closed = new AtomicBoolean(false);

    private volatile Socket socket;
    private volatile OutputStream out;
    private volatile ScheduledExecutorService pingExecutor;
    private volatile ScheduledFuture<?> pingFuture;

    public MinimalWebSocketClient(String host, int port, String pathAndQuery, Listener listener) {
        this.host = host;
        this.port = port;
        this.pathAndQuery = pathAndQuery;
        this.listener = listener;
    }

    /**
     * Validates that the target host is restricted to Tailscale IPv4 (100.64.0.0/10),
     * *.ts.net MagicDNS names, or localhost (localhost, 127.0.0.1, ::1).
     */
    public static boolean isAllowedHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.US);
        if (h.isEmpty()) return false;

        if (h.startsWith("[") && h.endsWith("]")) {
            h = h.substring(1, h.length() - 1);
            if (h.isEmpty()) return false;
        }

        if ("localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h)) {
            return true;
        }

        if (h.endsWith(".ts.net")) {
            return isValidTsNetHost(h);
        }

        return isTailscaleIpv4(h);
    }

    private static boolean isTailscaleIpv4(String h) {
        String[] parts = h.split("\\.", -1);
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            String p = parts[i];
            if (p.isEmpty() || p.length() > 3) return false;
            int val = 0;
            for (int j = 0; j < p.length(); j++) {
                char c = p.charAt(j);
                if (c < '0' || c > '9') return false;
                val = val * 10 + (c - '0');
            }
            if (val > 255) return false;
            // Reject leading zeros on multi-digit octets (e.g. "064")
            if (p.length() > 1 && p.charAt(0) == '0') return false;
            octets[i] = val;
        }
        // 100.64.0.0/10 -> 100.64.0.0 through 100.127.255.255
        return octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127;
    }

    private static boolean isValidTsNetHost(String h) {
        if (h.length() > 253) return false;
        String[] labels = h.split("\\.", -1);
        if (labels.length < 3) return false;
        for (String label : labels) {
            if (label.isEmpty() || label.length() > 63) return false;
            if (label.charAt(0) == '-' || label.charAt(label.length() - 1) == '-') return false;
            for (int i = 0; i < label.length(); i++) {
                char c = label.charAt(i);
                boolean ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-';
                if (!ok) return false;
            }
        }
        return true;
    }

    /**
     * Formats a host literal for use in HTTP Host header / URLs (wrapping IPv6 in brackets).
     */
    public static String formatHostForUrl(String host) {
        String h = host.trim();
        if (h.startsWith("[") && h.endsWith("]")) {
            return h;
        }
        if (h.indexOf(':') >= 0) {
            return "[" + h + "]";
        }
        return h;
    }

    /**
     * Strips surrounding brackets from IPv6 literals for raw Socket/InetSocketAddress usage.
     */
    public static String stripIpv6Brackets(String host) {
        String h = host.trim();
        if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
            return h.substring(1, h.length() - 1);
        }
        return h;
    }

    /**
     * Exact FNV-1a 32-bit hash matching packages/mobile/src/notifications.ts.
     * Result is always in [1, 2147483646].
     */
    public static int notificationIntId(String id) {
        int hash = 0x811c9dc5;
        if (id != null) {
            for (int i = 0; i < id.length(); i++) {
                hash ^= id.charAt(i);
                hash *= 0x01000193;
            }
        }
        return (int) ((hash & 0xffffffffL) % 2147483646L) + 1;
    }

    /**
     * Connects synchronously and blocks reading frames until closed or errored.
     */
    public void connectAndRun() {
        int closeCode = 1006;
        String closeReason = "";
        Throwable failure = null;

        try {
            if (!isAllowedHost(host)) {
                throw new SecurityException("Disallowed host");
            }

            Socket s = new Socket();
            this.socket = s;
            s.setTcpNoDelay(true);
            s.connect(new InetSocketAddress(stripIpv6Brackets(host), port), CONNECT_TIMEOUT_MS);
            s.setSoTimeout(SO_TIMEOUT_MS);

            if (closed.get()) {
                safeCloseSocket();
                return;
            }

            InputStream in = new BufferedInputStream(s.getInputStream());
            this.out = s.getOutputStream();

            performHandshake(in, this.out);

            if (closed.get()) {
                safeCloseSocket();
                return;
            }

            startPingLoop();
            if (listener != null) {
                listener.onOpen();
            }

            int[] closeInfo = readLoop(in);
            closeCode = closeInfo[0];
            closeReason = closeInfo[1] == 1 ? "Server closed" : "";
        } catch (Throwable t) {
            if (!closed.get()) {
                failure = t;
            } else {
                closeCode = 1000;
                closeReason = "Closed";
            }
        } finally {
            stopPingLoop();
            safeCloseSocket();
            closed.set(true);
        }

        if (failure != null && listener != null) {
            listener.onError(failure);
        }
        if (listener != null) {
            listener.onClose(closeCode, closeReason);
        }
    }

    private void performHandshake(InputStream in, OutputStream os) throws IOException {
        byte[] keyBytes = new byte[16];
        random.nextBytes(keyBytes);
        String wsKey = base64Encode(keyBytes);
        String expectedAccept = computeAcceptKey(wsKey);

        String hostHeader = formatHostForUrl(host) + ":" + port;
        StringBuilder req = new StringBuilder(256);
        req.append("GET ").append(pathAndQuery).append(" HTTP/1.1\r\n");
        req.append("Host: ").append(hostHeader).append("\r\n");
        req.append("Upgrade: websocket\r\n");
        req.append("Connection: Upgrade\r\n");
        req.append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n");
        req.append("Sec-WebSocket-Version: 13\r\n");
        req.append("\r\n");

        synchronized (writeLock) {
            os.write(req.toString().getBytes(UTF_8));
            os.flush();
        }

        String headers = readHttpHeaders(in);
        String[] lines = headers.split("\r\n");
        if (lines.length == 0 || !isStatus101(lines[0])) {
            String status = lines.length > 0 ? lines[0] : "empty response";
            throw new IOException("WebSocket upgrade failed: " + status);
        }

        String acceptHeader = null;
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
            if ("sec-websocket-accept".equals(name)) {
                acceptHeader = line.substring(colon + 1).trim();
                break;
            }
        }

        if (acceptHeader == null || !acceptHeader.equals(expectedAccept)) {
            throw new IOException("Invalid Sec-WebSocket-Accept header");
        }
    }

    private static boolean isStatus101(String statusLine) {
        if (!statusLine.startsWith("HTTP/1.1 ") && !statusLine.startsWith("HTTP/1.0 ")) {
            return false;
        }
        String rest = statusLine.substring(9).trim();
        return rest.equals("101") || rest.startsWith("101 ");
    }

    private static String readHttpHeaders(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(512);
        int matched = 0;
        while (buf.size() < MAX_HEADER_BYTES) {
            int b = in.read();
            if (b == -1) {
                throw new EOFException("Unexpected EOF during WebSocket handshake");
            }
            buf.write(b);
            if ((matched == 0 || matched == 2) && b == '\r') {
                matched++;
            } else if ((matched == 1 || matched == 3) && b == '\n') {
                matched++;
                if (matched == 4) {
                    return new String(buf.toByteArray(), UTF_8);
                }
            } else if (b == '\r') {
                matched = 1;
            } else {
                matched = 0;
            }
        }
        throw new IOException("HTTP response headers too large");
    }

    private int[] readLoop(InputStream in) throws IOException {
        ByteArrayOutputStream fragBuf = null;
        int fragOpcode = -1;

        while (!closed.get()) {
            int b0 = in.read();
            if (b0 == -1) {
                return new int[]{1006, 0};
            }
            int b1 = readByte(in);

            boolean fin = (b0 & 0x80) != 0;
            int opcode = b0 & 0x0F;
            boolean masked = (b1 & 0x80) != 0;
            long payloadLen = b1 & 0x7F;

            if (payloadLen == 126) {
                int hi = readByte(in);
                int lo = readByte(in);
                payloadLen = ((hi & 0xFF) << 8) | (lo & 0xFF);
            } else if (payloadLen == 127) {
                long len = 0;
                for (int i = 0; i < 8; i++) {
                    len = (len << 8) | (readByte(in) & 0xFFL);
                }
                if (len < 0) {
                    throw new IOException("Invalid 64-bit WebSocket payload length");
                }
                payloadLen = len;
            }

            if (payloadLen > MAX_MESSAGE_BYTES) {
                throw new IOException("WebSocket frame too large");
            }

            byte[] maskKey = null;
            if (masked) {
                maskKey = readExact(in, 4);
            }

            byte[] payload = readExact(in, (int) payloadLen);
            if (masked && maskKey != null) {
                for (int i = 0; i < payload.length; i++) {
                    payload[i] ^= maskKey[i & 3];
                }
            }

            // Control frames may be interleaved between fragmented data frames
            if (opcode >= 0x8) {
                if (payload.length > MAX_CONTROL_BYTES) {
                    throw new IOException("WebSocket control frame too large");
                }
                if (opcode == OPCODE_PING) {
                    sendFrame(OPCODE_PONG, payload);
                } else if (opcode == OPCODE_PONG) {
                    // Heartbeat acknowledged
                } else if (opcode == OPCODE_CLOSE) {
                    int code = 1000;
                    if (payload.length >= 2) {
                        code = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
                    }
                    try {
                        byte[] reply = new byte[]{(byte) ((code >> 8) & 0xFF), (byte) (code & 0xFF)};
                        sendFrame(OPCODE_CLOSE, reply);
                    } catch (IOException ignored) {
                        // Best-effort close frame
                    }
                    return new int[]{code, 1};
                }
                continue;
            }

            if (opcode == OPCODE_TEXT || opcode == OPCODE_BINARY) {
                if (fin) {
                    if (opcode == OPCODE_TEXT && listener != null) {
                        listener.onMessage(new String(payload, UTF_8));
                    }
                } else {
                    fragOpcode = opcode;
                    fragBuf = new ByteArrayOutputStream(Math.max(payload.length, 256));
                    fragBuf.write(payload);
                }
            } else if (opcode == OPCODE_CONT) {
                if (fragBuf == null) {
                    throw new IOException("Unexpected continuation frame");
                }
                if (fragBuf.size() + payload.length > MAX_MESSAGE_BYTES) {
                    throw new IOException("Fragmented WebSocket message too large");
                }
                fragBuf.write(payload);
                if (fin) {
                    byte[] complete = fragBuf.toByteArray();
                    int completedOpcode = fragOpcode;
                    fragBuf = null;
                    fragOpcode = -1;
                    if (completedOpcode == OPCODE_TEXT && listener != null) {
                        listener.onMessage(new String(complete, UTF_8));
                    }
                }
            }
        }

        return new int[]{1000, 0};
    }

    private void sendFrame(int opcode, byte[] payload) throws IOException {
        if (closed.get()) return;
        OutputStream os = this.out;
        if (os == null) return;

        int len = payload != null ? payload.length : 0;
        byte[] mask = new byte[4];
        random.nextBytes(mask);

        ByteArrayOutputStream frame = new ByteArrayOutputStream(len + 14);
        frame.write(0x80 | (opcode & 0x0F));
        if (len <= 125) {
            frame.write(0x80 | len);
        } else if (len <= 0xFFFF) {
            frame.write(0x80 | 126);
            frame.write((len >> 8) & 0xFF);
            frame.write(len & 0xFF);
        } else {
            frame.write(0x80 | 127);
            long l = len;
            for (int i = 7; i >= 0; i--) {
                frame.write((int) ((l >> (8 * i)) & 0xFF));
            }
        }
        frame.write(mask);
        if (payload != null) {
            for (int i = 0; i < len; i++) {
                frame.write(payload[i] ^ mask[i & 3]);
            }
        }

        byte[] bytes = frame.toByteArray();
        synchronized (writeLock) {
            if (closed.get()) return;
            os.write(bytes);
            os.flush();
        }
    }

    private void startPingLoop() {
        ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "helm-ws-ping");
            t.setDaemon(true);
            return t;
        });
        this.pingExecutor = exec;
        this.pingFuture = exec.scheduleWithFixedDelay(() -> {
            if (closed.get()) return;
            try {
                sendFrame(OPCODE_PING, new byte[0]);
            } catch (IOException e) {
                close();
            }
        }, PING_INTERVAL_SEC, PING_INTERVAL_SEC, TimeUnit.SECONDS);
    }

    private void stopPingLoop() {
        ScheduledFuture<?> f = this.pingFuture;
        if (f != null) {
            f.cancel(true);
            this.pingFuture = null;
        }
        ScheduledExecutorService exec = this.pingExecutor;
        if (exec != null) {
            exec.shutdownNow();
            this.pingExecutor = null;
        }
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        stopPingLoop();
        try {
            sendCloseFrame();
        } catch (Throwable ignored) {
            // Socket may already be broken or disallowed on current thread
        } finally {
            safeCloseSocket();
        }
    }

    private void sendCloseFrame() throws IOException {
        OutputStream os = this.out;
        if (os == null) return;
        byte[] mask = new byte[4];
        random.nextBytes(mask);
        byte[] frame = new byte[6];
        frame[0] = (byte) (0x80 | OPCODE_CLOSE);
        frame[1] = (byte) 0x80; // masked, len 0
        System.arraycopy(mask, 0, frame, 2, 4);
        synchronized (writeLock) {
            os.write(frame);
            os.flush();
        }
    }

    private void safeCloseSocket() {
        Socket s = this.socket;
        this.socket = null;
        if (s != null) {
            try {
                s.close();
            } catch (IOException ignored) {
                // Ignore close errors
            }
        }
    }

    private static int readByte(InputStream in) throws IOException {
        int b = in.read();
        if (b == -1) {
            throw new EOFException("Unexpected EOF reading WebSocket frame");
        }
        return b;
    }

    private static byte[] readExact(InputStream in, int length) throws IOException {
        byte[] buf = new byte[length];
        int offset = 0;
        while (offset < length) {
            int n = in.read(buf, offset, length - offset);
            if (n == -1) {
                throw new EOFException("Unexpected EOF reading WebSocket payload");
            }
            offset += n;
        }
        return buf;
    }

    private static String computeAcceptKey(String wsKey) {
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            byte[] digest = sha1.digest((wsKey + WS_GUID).getBytes(UTF_8));
            return base64Encode(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-1 unavailable", e);
        }
    }

    private static String base64Encode(byte[] input) {
        int len = input.length;
        StringBuilder out = new StringBuilder(((len + 2) / 3) * 4);
        int i = 0;
        while (i < len) {
            int b0 = input[i++] & 0xFF;
            int b1 = i < len ? (input[i++] & 0xFF) : -1;
            int b2 = i < len ? (input[i++] & 0xFF) : -1;

            out.append(BASE64_CHARS[b0 >> 2]);
            out.append(BASE64_CHARS[((b0 & 0x03) << 4) | (b1 >= 0 ? (b1 >> 4) : 0)]);
            out.append(b1 >= 0 ? BASE64_CHARS[((b1 & 0x0F) << 2) | (b2 >= 0 ? (b2 >> 6) : 0)] : '=');
            out.append(b2 >= 0 ? BASE64_CHARS[b2 & 0x3F] : '=');
        }
        return out.toString();
    }
}
