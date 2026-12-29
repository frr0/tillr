package dev.tillr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.SocketFactory;
import javax.net.ssl.ExtendedSSLSession;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SNIServerName;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;
import org.junit.AfterClass;
import org.junit.BeforeClass;
import org.junit.Test;

public class TlsWebSocketClientTest {

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final String NAME = "tls.test";

    private static File keyStoreFile;
    private static SSLContext serverContext;
    private static SSLSocketFactory trustingFactory;

    /** Sends every connection to loopback, so that tests can use names that do not resolve. */
    private static final SocketFactory LOOPBACK = new SocketFactory() {
        @Override
        public Socket createSocket() {
            return new Socket() {
                @Override
                public void connect(SocketAddress endpoint, int timeout) throws IOException {
                    int port = ((InetSocketAddress) endpoint).getPort();
                    super.connect(new InetSocketAddress("127.0.0.1", port), timeout);
                }
            };
        }

        @Override
        public Socket createSocket(String host, int port) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress local, int localPort) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Socket createSocket(InetAddress host, int port) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) {
            throw new UnsupportedOperationException();
        }
    };

    /** The JDK's default verifier rejects everything, unlike Android's: match the DNS SANs. */
    private static final HostnameVerifier SAN_VERIFIER = (host, session) -> {
        try {
            X509Certificate cert = (X509Certificate) session.getPeerCertificates()[0];
            for (List<?> san : cert.getSubjectAlternativeNames()) {
                if (host.equals(san.get(1))) return true;
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    };

    @BeforeClass
    public static void createCertificate() throws Exception {
        keyStoreFile = File.createTempFile("tillr-tls", ".p12");
        assertTrue(keyStoreFile.delete());
        char[] password = "changeit".toCharArray();
        String keytool = new File(System.getProperty("java.home"), "bin/keytool").getPath();
        Process process = new ProcessBuilder(keytool, "-genkeypair", "-keyalg", "RSA",
                "-keysize", "2048", "-alias", "server", "-dname", "CN=" + NAME,
                "-ext", "SAN=dns:" + NAME, "-validity", "2", "-storetype", "PKCS12",
                "-keystore", keyStoreFile.getPath(), "-storepass", "changeit")
                .inheritIO().start();
        assertEquals(0, process.waitFor());

        KeyStore keys = KeyStore.getInstance("PKCS12");
        try (InputStream in = new FileInputStream(keyStoreFile)) {
            keys.load(in, password);
        }
        KeyManagerFactory keyManagers =
                KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        keyManagers.init(keys, password);
        serverContext = SSLContext.getInstance("TLS");
        serverContext.init(keyManagers.getKeyManagers(), null, null);

        KeyStore trusted = KeyStore.getInstance("PKCS12");
        trusted.load(null, null);
        trusted.setCertificateEntry("server", keys.getCertificate("server"));
        TrustManagerFactory trustManagers =
                TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        trustManagers.init(trusted);
        SSLContext clientContext = SSLContext.getInstance("TLS");
        clientContext.init(null, trustManagers.getTrustManagers(), null);
        trustingFactory = clientContext.getSocketFactory();
    }

    @AfterClass
    public static void deleteCertificate() {
        if (keyStoreFile != null) keyStoreFile.delete();
    }

    /** What the client reported, and the thread it runs on. */
    private static final class Client implements MinimalWebSocketClient.Listener {
        final AtomicReference<Throwable> error = new AtomicReference<>();
        final java.util.concurrent.CountDownLatch opened = new java.util.concurrent.CountDownLatch(1);
        volatile String message;
        MinimalWebSocketClient socket;
        Thread thread;

        static Client start(String host, int port, SSLSocketFactory factory) {
            Client c = new Client();
            c.socket = new MinimalWebSocketClient(host, port, "https", false, "/s?ticket=secret",
                    c, LOOPBACK, factory, SAN_VERIFIER);
            c.thread = new Thread(c.socket::connectAndRun, "test-tls-client");
            c.thread.start();
            return c;
        }

        void awaitEnd() throws InterruptedException {
            thread.join(3000);
            assertFalse("Client still running", thread.isAlive());
        }

        @Override
        public void onOpen() {
            opened.countDown();
        }

        @Override
        public void onMessage(String text) {
            message = text;
        }

        @Override
        public void onClose(int code, String reason) {
        }

        @Override
        public void onError(Throwable t) {
            error.set(t);
        }
    }

    private static SSLServerSocket listen() throws IOException {
        SSLServerSocket server = (SSLServerSocket) serverContext.getServerSocketFactory()
                .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        server.setSoTimeout(5000);
        return server;
    }

    private static SSLSocket accept(SSLServerSocket server) throws IOException {
        SSLSocket conn = (SSLSocket) server.accept();
        conn.setSoTimeout(5000);
        return conn;
    }

    private static String readRequest(InputStream in) throws IOException {
        StringBuilder request = new StringBuilder();
        while (request.indexOf("\r\n\r\n") < 0) {
            int b = in.read();
            if (b == -1) break;
            request.append((char) b);
        }
        return request.toString();
    }

    private static void upgrade(SSLSocket conn, String request) throws Exception {
        String key = request.split("Sec-WebSocket-Key: ")[1].split("\r\n")[0];
        String accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
                .digest((key + WS_GUID).getBytes(StandardCharsets.UTF_8)));
        conn.getOutputStream().write(("HTTP/1.1 101 Switching Protocols\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        conn.getOutputStream().flush();
    }

    /** True when the peer went away without sending any application data. */
    private static boolean sendsNothing(SSLSocket conn) {
        try {
            return conn.getInputStream().read() == -1;
        } catch (IOException e) {
            return true;
        }
    }

    @Test
    public void connectsSendsSniAndCloses() throws Exception {
        try (SSLServerSocket server = listen()) {
            // The trailing dot must reach neither SNI nor the verifier.
            Client client = Client.start(NAME + ".", server.getLocalPort(), trustingFactory);
            try (SSLSocket conn = accept(server)) {
                String request = readRequest(conn.getInputStream());
                assertTrue(request, request.startsWith("GET /s?ticket=secret HTTP/1.1\r\n"));
                assertTrue(request,
                        request.contains("Host: " + NAME + ".:" + server.getLocalPort() + "\r\n"));
                List<SNIServerName> names =
                        ((ExtendedSSLSession) conn.getSession()).getRequestedServerNames();
                assertEquals(1, names.size());
                assertEquals(NAME, ((SNIHostName) names.get(0)).getAsciiName());

                upgrade(conn, request);
                conn.getOutputStream().write(new byte[]{(byte) 0x81, 2, 'h', 'i'});
                conn.getOutputStream().flush();
                assertTrue(client.opened.await(3, TimeUnit.SECONDS));

                client.socket.close();
                // A masked close frame, then the end of the stream.
                assertEquals(0x88, conn.getInputStream().read());
                client.awaitEnd();
            }
            assertNull(client.error.get());
        }
    }

    @Test
    public void rejectsUntrustedCertificate() throws Exception {
        try (SSLServerSocket server = listen()) {
            // null: the platform's own trust store, which does not know the test certificate.
            Client client = Client.start(NAME, server.getLocalPort(), null);
            try (SSLSocket conn = accept(server)) {
                assertTrue(sendsNothing(conn));
            }
            client.awaitEnd();
            assertNotNull(client.error.get());
        }
    }

    @Test
    public void rejectsWrongHostnameBeforeSendingTheRequest() throws Exception {
        try (SSLServerSocket server = listen()) {
            Client client = Client.start("other.test", server.getLocalPort(), trustingFactory);
            try (SSLSocket conn = accept(server)) {
                conn.startHandshake();
                assertTrue(sendsNothing(conn));
            }
            client.awaitEnd();
            assertTrue(String.valueOf(client.error.get()),
                    client.error.get() instanceof javax.net.ssl.SSLPeerUnverifiedException);
        }
    }

    @Test
    public void closeAbortsAStalledHandshake() throws Exception {
        try (java.net.ServerSocket server =
                new java.net.ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(5000);
            Client client = Client.start(NAME, server.getLocalPort(), trustingFactory);
            try (Socket conn = server.accept()) {
                conn.setSoTimeout(5000);
                assertTrue(conn.getInputStream().read() >= 0); // ClientHello, never answered

                client.socket.close();
                client.awaitEnd();
                try {
                    while (conn.getInputStream().read() >= 0) {
                        // Drain up to the end of the stream
                    }
                } catch (SocketException reset) {
                    // Also fine: the client is gone
                }
            }
            assertNull(client.error.get());
        }
    }

    @Test
    public void closeBeforeConnectingNeverConnects() {
        Client client = new Client();
        client.socket = new MinimalWebSocketClient(NAME, 1, "https", false, "/s", client,
                LOOPBACK, trustingFactory, SAN_VERIFIER);
        client.socket.close();
        client.socket.connectAndRun();
        assertNull(client.error.get());
    }
}
