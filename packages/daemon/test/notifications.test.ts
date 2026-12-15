import { describe, expect, it } from 'vitest';
import type { NotificationStreamEvent } from '@shellgui/shared';
import { NotificationStore } from '../src/notifications.js';

describe('NotificationStore', () => {
  it('broadcasts snapshot, created, and synced read events across subscribers', () => {
    const store = new NotificationStore(10);
    const eventsA: NotificationStreamEvent[] = [];
    const eventsB: NotificationStreamEvent[] = [];

    const unsubA = store.subscribe((ev) => eventsA.push(ev));
    expect(eventsA).toEqual([{ type: 'snapshot', notifications: [] }]);

    const created = store.push({
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agent: 'agy',
      cwd: '/home/francesco/Progetti/shellgui',
      preview: '  Build   succeeded!\n',
      kind: 'turn_complete',
    });

    expect(created.projectName).toBe('shellgui');
    expect(created.preview).toBe('Build succeeded!');
    expect(created.read).toBe(false);
    expect(eventsA[1]).toEqual({ type: 'created', notification: created });

    // Second subscriber receives the existing unread notification in its initial snapshot
    const unsubB = store.subscribe((ev) => eventsB.push(ev));
    expect(eventsB[0]).toEqual({ type: 'snapshot', notifications: [created] });

    // Marking read by conversationId notifies all subscribers
    const readIds = store.markRead({ conversationId: 'conv-1' });
    expect(readIds).toEqual([created.id]);
    expect(eventsA[2]).toEqual({ type: 'read', ids: [created.id] });
    expect(eventsB[1]).toEqual({ type: 'read', ids: [created.id] });

    // Re-marking read is a no-op
    expect(store.markRead({ conversationId: 'conv-1' })).toEqual([]);

    unsubA();
    unsubB();
  });
});
