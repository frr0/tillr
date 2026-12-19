package dev.shellgui.app;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;

/**
 * Pure Java tracker for notification snapshot deduplication and createdAt watermarking.
 * Keeps at most MAX_SEEN_IDS recent IDs in insertion/recency order.
 */
public class NotificationSnapshotTracker {

    public static final int MAX_SEEN_IDS = 100;

    public static final class Entry {
        public final String id;
        public final String createdAt;
        public final boolean read;

        public Entry(String id, String createdAt, boolean read) {
            this.id = id;
            this.createdAt = createdAt;
            this.read = read;
        }
    }

    public static final class SnapshotResult {
        public final List<Entry> toNotify;
        public final List<String> toCancel;
        public final boolean dirty;

        public SnapshotResult(List<Entry> toNotify, List<String> toCancel, boolean dirty) {
            this.toNotify = toNotify;
            this.toCancel = toCancel;
            this.dirty = dirty;
        }
    }

    private final LinkedHashSet<String> seenIds = new LinkedHashSet<>();
    private String lastCreatedAt;
    private boolean hasWatermark;

    public NotificationSnapshotTracker() {
        this(null, null, false);
    }

    public NotificationSnapshotTracker(
            Collection<String> initialSeenIds,
            String initialLastCreatedAt,
            boolean initialHasWatermark
    ) {
        if (initialSeenIds != null) {
            for (String id : initialSeenIds) {
                if (id != null && !id.isEmpty()) {
                    addSeenBounded(id);
                }
            }
        }
        this.lastCreatedAt = normalizeTimestamp(initialLastCreatedAt);
        this.hasWatermark = initialHasWatermark;
    }

    public synchronized boolean hasWatermark() {
        return hasWatermark;
    }

    public synchronized String getLastCreatedAt() {
        return lastCreatedAt;
    }

    public synchronized List<String> getSeenIds() {
        return new ArrayList<>(seenIds);
    }

    /**
     * Records a newly received "created" notification.
     * Returns true if state changed (new ID, watermark advanced, or watermark initialized).
     */
    public synchronized boolean recordCreated(String id, String createdAt) {
        boolean dirty = false;
        if (!hasWatermark) {
            hasWatermark = true;
            dirty = true;
        }
        if (id != null && !id.isEmpty() && addSeenBounded(id)) {
            dirty = true;
        }
        String ts = normalizeTimestamp(createdAt);
        if (ts != null && (lastCreatedAt == null || ts.compareTo(lastCreatedAt) > 0)) {
            lastCreatedAt = ts;
            dirty = true;
        }
        return dirty;
    }

    /**
     * Processes a snapshot list.
     * - First install (!hasWatermark): seeds seenIds and watermark without notifying.
     * - Subsequent snapshots / post-restart (hasWatermark): notifies unread items that are
     *   not in seenIds and have createdAt >= previous watermark (or missing watermark/createdAt).
     */
    public synchronized SnapshotResult processSnapshot(List<Entry> entries) {
        List<Entry> toNotify = new ArrayList<>();
        List<String> toCancel = new ArrayList<>();
        boolean dirty = false;

        boolean firstInstall = !hasWatermark;
        String prevWatermark = this.lastCreatedAt;
        String maxCreatedAt = this.lastCreatedAt;

        if (entries != null) {
            for (Entry entry : entries) {
                if (entry == null || entry.id == null || entry.id.isEmpty()) {
                    continue;
                }
                String ts = normalizeTimestamp(entry.createdAt);
                if (ts != null && (maxCreatedAt == null || ts.compareTo(maxCreatedAt) > 0)) {
                    maxCreatedAt = ts;
                }

                if (firstInstall) {
                    if (addSeenBounded(entry.id)) {
                        dirty = true;
                    }
                    if (entry.read) {
                        toCancel.add(entry.id);
                    }
                } else {
                    if (entry.read) {
                        if (addSeenBounded(entry.id)) {
                            dirty = true;
                        }
                        toCancel.add(entry.id);
                    } else {
                        boolean alreadySeen = seenIds.contains(entry.id);
                        boolean afterWatermark = (prevWatermark == null
                                || ts == null
                                || ts.compareTo(prevWatermark) >= 0);
                        if (addSeenBounded(entry.id)) {
                            dirty = true;
                        }
                        if (!alreadySeen && afterWatermark) {
                            toNotify.add(entry);
                        }
                    }
                }
            }
        }

        if (firstInstall) {
            hasWatermark = true;
            dirty = true;
        }
        if (maxCreatedAt != null && !maxCreatedAt.equals(lastCreatedAt)) {
            lastCreatedAt = maxCreatedAt;
            dirty = true;
        }

        return new SnapshotResult(toNotify, toCancel, dirty);
    }

    private boolean addSeenBounded(String id) {
        if (seenIds.contains(id)) {
            // Refresh recency ordering without marking state dirty
            seenIds.remove(id);
            seenIds.add(id);
            return false;
        }
        while (seenIds.size() >= MAX_SEEN_IDS) {
            Iterator<String> it = seenIds.iterator();
            if (it.hasNext()) {
                it.next();
                it.remove();
            } else {
                break;
            }
        }
        seenIds.add(id);
        return true;
    }

    private static String normalizeTimestamp(String ts) {
        if (ts == null) return null;
        String trimmed = ts.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
