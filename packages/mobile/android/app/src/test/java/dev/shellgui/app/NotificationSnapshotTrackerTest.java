package dev.shellgui.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class NotificationSnapshotTrackerTest {

    @Test
    public void firstInstallSeedsWithoutNotifyingAndCancelsRead() {
        NotificationSnapshotTracker tracker = new NotificationSnapshotTracker();
        assertFalse(tracker.hasWatermark());

        List<NotificationSnapshotTracker.Entry> snapshot = Arrays.asList(
                new NotificationSnapshotTracker.Entry("n1", "2026-01-01T10:00:00.000Z", false),
                new NotificationSnapshotTracker.Entry("n2", "2026-01-01T10:05:00.000Z", true)
        );
        NotificationSnapshotTracker.SnapshotResult res = tracker.processSnapshot(snapshot);

        assertTrue(res.dirty);
        assertTrue(tracker.hasWatermark());
        assertEquals("2026-01-01T10:05:00.000Z", tracker.getLastCreatedAt());
        assertTrue(res.toNotify.isEmpty());
        assertEquals(Arrays.asList("n2"), res.toCancel);
        assertEquals(Arrays.asList("n1", "n2"), tracker.getSeenIds());
    }

    @Test
    public void postRestartSnapshotAlertsOnlyUnseenUnreadAtOrAfterWatermark() {
        // Simulate process restart restoring persisted state
        NotificationSnapshotTracker tracker = new NotificationSnapshotTracker(
                Arrays.asList("n1", "n2"),
                "2026-01-01T10:05:00.000Z",
                true
        );

        List<NotificationSnapshotTracker.Entry> snapshot = Arrays.asList(
                // Already seen unread -> must NOT re-alert
                new NotificationSnapshotTracker.Entry("n1", "2026-01-01T10:00:00.000Z", false),
                // Old evicted unread (before watermark) -> must NOT re-alert
                new NotificationSnapshotTracker.Entry("n0-old", "2026-01-01T09:59:59.000Z", false),
                // New unread items sorted newest-first, both >= previous watermark -> BOTH alert
                new NotificationSnapshotTracker.Entry("n4", "2026-01-01T10:10:00.000Z", false),
                new NotificationSnapshotTracker.Entry("n3", "2026-01-01T10:05:00.000Z", false),
                // Read item -> cancel only
                new NotificationSnapshotTracker.Entry("n5", "2026-01-01T10:11:00.000Z", true)
        );

        NotificationSnapshotTracker.SnapshotResult res = tracker.processSnapshot(snapshot);

        assertTrue(res.dirty);
        assertEquals(2, res.toNotify.size());
        assertEquals("n4", res.toNotify.get(0).id);
        assertEquals("n3", res.toNotify.get(1).id);
        assertEquals(Arrays.asList("n5"), res.toCancel);
        assertEquals("2026-01-01T10:11:00.000Z", tracker.getLastCreatedAt());
    }

    @Test
    public void recordCreatedAdvancesWatermarkAndBoundsSeenIdsTo100() {
        NotificationSnapshotTracker tracker = new NotificationSnapshotTracker();
        for (int i = 0; i < 120; i++) {
            String ts = String.format("2026-01-01T10:00:%02d.%03dZ", i / 60, i % 60);
            assertTrue(tracker.recordCreated("id-" + i, ts));
        }

        List<String> seen = tracker.getSeenIds();
        assertEquals(NotificationSnapshotTracker.MAX_SEEN_IDS, seen.size());
        assertEquals("id-20", seen.get(0));
        assertEquals("id-119", seen.get(99));

        // Re-recording an existing ID refreshes recency without marking dirty
        assertFalse(tracker.recordCreated("id-20", "2026-01-01T10:00:00.000Z"));
        assertEquals("id-20", tracker.getSeenIds().get(99));

        // Duplicate snapshot check does not notify existing recent IDs
        List<NotificationSnapshotTracker.Entry> dupSnapshot = new ArrayList<>();
        dupSnapshot.add(new NotificationSnapshotTracker.Entry("id-119", "2026-01-01T10:01:59.000Z", false));
        NotificationSnapshotTracker.SnapshotResult res = tracker.processSnapshot(dupSnapshot);
        assertTrue(res.toNotify.isEmpty());
    }
}
