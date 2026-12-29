package dev.tillr.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NotificationHelpersTest {

    @Test
    public void notificationIntIdMatchesJsFnv1aVectors() {
        assertEquals(18652616, MinimalWebSocketClient.notificationIntId(""));
        assertEquals(1156563014, MinimalWebSocketClient.notificationIntId("test-id"));
        assertEquals(144586027, MinimalWebSocketClient.notificationIntId("550e8400-e29b-41d4-a716-446655440000"));
        assertEquals(1035418323, MinimalWebSocketClient.notificationIntId("notif-123"));
        assertEquals(856211069, MinimalWebSocketClient.notificationIntId("café"));
    }

    @Test
    public void notificationIntIdAlwaysInPositiveSafeRange() {
        String[] samples = {"", "a", "abc", "session-1", "notif-xyz-999999", "\u0000\uffff"};
        for (String s : samples) {
            int id = MinimalWebSocketClient.notificationIntId(s);
            assertTrue("Expected >= 1 for " + s + ", got " + id, id >= 1);
            assertTrue("Expected <= 2147483646 for " + s + ", got " + id, id <= 2147483646);
        }
    }

    @Test
    public void isAllowedHostAcceptsTailscaleAndLocalhost() {
        assertTrue(MinimalWebSocketClient.isAllowedHost("100.64.0.1", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("100.64.0.0", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("100.127.255.254", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("100.100.100.100", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("mybox.ts.net", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("dev.tail1234.ts.net", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("MYBOX.TS.NET", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("localhost", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("LOCALHOST", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("127.0.0.1", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("::1", "http", false));
        assertTrue(MinimalWebSocketClient.isAllowedHost("[::1]", "http", false));
    }

    @Test
    public void isAllowedHostRejectsNonTailscaleAndMalformedHosts() {
        assertFalse(MinimalWebSocketClient.isAllowedHost(null, "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("   ", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("100.63.255.255", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("100.128.0.0", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("100.064.0.1", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("evil.com", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("192.168.1.1", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("10.0.0.1", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost(".ts.net", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("..ts.net", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("foo.ts.net.evil.com", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("127.0.0.1.evil.com", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("user@100.64.0.1", "http", false));
        assertFalse(MinimalWebSocketClient.isAllowedHost("100.64.0.1:8080", "http", false));
    }

    @Test
    public void shouldSuppressUsesOrLogicWhenInForeground() {
        // Background never suppresses
        TillrNotificationPlugin.setStateForTest(false, "sess-1", "conv-1");
        assertFalse(TillrNotificationPlugin.shouldSuppress("sess-1", "conv-1"));

        // Foreground: matches sessionId even if conversationId differs (OR logic)
        TillrNotificationPlugin.setStateForTest(true, "sess-1", "conv-1");
        assertTrue(TillrNotificationPlugin.shouldSuppress("sess-1", "conv-other"));
        assertTrue(TillrNotificationPlugin.shouldSuppress("sess-1", null));

        // Foreground: matches conversationId even if sessionId differs
        assertTrue(TillrNotificationPlugin.shouldSuppress("sess-other", "conv-1"));
        assertTrue(TillrNotificationPlugin.shouldSuppress(null, "conv-1"));

        // Foreground: neither matches
        assertFalse(TillrNotificationPlugin.shouldSuppress("sess-other", "conv-other"));
        assertFalse(TillrNotificationPlugin.shouldSuppress(null, null));

        // Foreground: empty/null active values do not match empty/null incoming values
        TillrNotificationPlugin.setStateForTest(true, null, null);
        assertFalse(TillrNotificationPlugin.shouldSuppress(null, null));
        assertFalse(TillrNotificationPlugin.shouldSuppress("", ""));
        assertFalse(TillrNotificationPlugin.shouldSuppress("sess-1", "conv-1"));
    }

    @Test
    public void scheduleKindHelpersRecognizeAllScheduleKinds() {
        assertTrue(TillrNotificationPlugin.isScheduleKind("schedule_started"));
        assertTrue(TillrNotificationPlugin.isScheduleKind("schedule_completed"));
        assertTrue(TillrNotificationPlugin.isScheduleKind("schedule_failed"));
        assertFalse(TillrNotificationPlugin.isScheduleKind("turn_complete"));
        assertFalse(TillrNotificationPlugin.isScheduleKind(null));

        assertEquals(" (Schedule started)", TillrNotificationService.notificationKindSuffix("schedule_started"));
        assertEquals(" (Schedule completed)", TillrNotificationService.notificationKindSuffix("schedule_completed"));
        assertEquals(" (Schedule failed)", TillrNotificationService.notificationKindSuffix("schedule_failed"));
        assertEquals(" (Error)", TillrNotificationService.notificationKindSuffix("error"));
        assertEquals(" (Question)", TillrNotificationService.notificationKindSuffix("question"));
        assertEquals("", TillrNotificationService.notificationKindSuffix("turn_complete"));
    }
}
