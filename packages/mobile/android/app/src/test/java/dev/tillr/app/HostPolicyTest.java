package dev.tillr.app;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/** The cases mirror checkHost() in packages/shared/src/hosts.ts. */
public class HostPolicyTest {

    private enum Policy { OK, NEEDS_CONSENT, FORBIDDEN }

    private static void check(String scheme, Policy expected, String... hosts) {
        for (String host : hosts) {
            String label = scheme + " " + host;
            assertEquals(label, expected == Policy.OK,
                    MinimalWebSocketClient.isAllowedHost(host, scheme, false));
            assertEquals(label + " with consent", expected != Policy.FORBIDDEN,
                    MinimalWebSocketClient.isAllowedHost(host, scheme, true));
        }
    }

    @Test
    public void httpsAcceptsBareHostnamesAndIpLiterals() {
        check("https", Policy.OK,
                "example.com", "EXAMPLE.com", "example.com.", "my_host.lan", "nas", "localhost",
                "8.8.8.8", "192.168.1.2", "172.32.0.1", "::1", "[::1]", "2001:db8::1",
                "[fd00::1]", "::ffff:1.2.3.4", "1:2:3:4:5:6:7:8", "1.example");
    }

    @Test
    public void httpsRejectsAnythingThatIsNotABareHost() {
        check("https", Policy.FORBIDDEN,
                null, "", " ", "example.com/path", "user@example.com", "example.com:443",
                "example.com?q", "example.com#f", "exa mple.com", " example.com", "example.com ",
                "-a.com", "a-.com", "a..com", "example.com..", "[example.com]", "[::1]:443",
                "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "fe80::1%eth0", ":::",
                "0177.0.0.1", "100.064.0.1", "256.1.1.1", "1.2.3", "1.2.3.4.", "foo.123",
                "0x7f000001", repeat("a.", 127) + "a", repeat("a", 64) + ".com");
    }

    @Test
    public void httpAllowsTailscaleAndLocalhostWithoutConsent() {
        for (String scheme : new String[]{"http", null}) {
            check(scheme, Policy.OK,
                    "localhost", "127.0.0.1", "::1", "[::1]", "100.64.0.1", "100.127.255.255",
                    "box.tail1234.ts.net", " mybox.ts.net ");
        }
    }

    @Test
    public void httpNeedsConsentForPrivateIps() {
        check("http", Policy.NEEDS_CONSENT,
                "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
                "fc00::1", "fd12:3456::1", "[FD00::1]");
    }

    @Test
    public void httpRejectsPublicAndMalformedHosts() {
        check("http", Policy.FORBIDDEN,
                null, "", "example.com", "nas", "nas.lan", "8.8.8.8", "172.15.0.1", "172.32.0.1",
                "192.169.0.1", "100.63.0.1", "100.128.0.1", "010.0.0.1", "192.168.001.1",
                "2001:db8::1", "fe80::1", "fc::1", "[localhost]", "[10.0.0.1]",
                "10.0.0.1:80", "10.0.0.1/x", "user@10.0.0.1");
    }

    @Test
    public void otherSchemesAreForbidden() {
        check("ws", Policy.FORBIDDEN, "localhost", "example.com");
        check("HTTPS", Policy.FORBIDDEN, "example.com");
        check("", Policy.FORBIDDEN, "localhost");
    }

    private static String repeat(String s, int times) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < times; i++) out.append(s);
        return out.toString();
    }
}
