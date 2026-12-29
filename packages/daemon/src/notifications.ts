import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AgentType,
  MarkNotificationsReadRequest,
  NotificationItem,
  NotificationKind,
  NotificationStreamEvent,
} from '@tillr/shared';

export interface CreateNotificationInput {
  sessionId: string;
  conversationId?: string;
  scheduleId?: string;
  agent: AgentType;
  cwd: string;
  /** Main project folder, when `cwd` is a session worktree. */
  projectCwd?: string;
  preview?: string;
  kind: NotificationKind;
}

type NotificationListener = (ev: NotificationStreamEvent) => void;

function cleanPreview(raw: string | undefined, kind: NotificationKind): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length > 140) {
    return `${normalized.slice(0, 137)}...`;
  }
  if (normalized) return normalized;
  if (kind === 'error') return 'Agent encountered an error.';
  if (kind === 'question') return 'Agent is waiting for your choice.';
  if (kind === 'schedule_started') return 'Scheduled job started.';
  if (kind === 'schedule_completed') return 'Scheduled job completed.';
  if (kind === 'schedule_failed') return 'Scheduled job failed.';
  return 'Response ready.';
}

export class NotificationStore {
  private readonly items: NotificationItem[] = [];
  private readonly listeners = new Set<NotificationListener>();

  constructor(private readonly maxItems: number = 50) {}

  push(input: CreateNotificationInput): NotificationItem {
    const folder = input.projectCwd ?? input.cwd;
    const projectName = path.basename(folder.replace(/\/+$/, '')) || folder || 'Project';
    const item: NotificationItem = {
      id: crypto.randomUUID(),
      sessionId: input.sessionId,
      conversationId: input.conversationId,
      ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
      agent: input.agent,
      projectName,
      cwd: input.cwd,
      preview: cleanPreview(input.preview, input.kind),
      kind: input.kind,
      createdAt: new Date().toISOString(),
      read: false,
    };
    this.items.unshift(item);
    if (this.items.length > this.maxItems) {
      this.items.length = this.maxItems;
    }
    this.broadcast({ type: 'created', notification: item });
    return item;
  }

  list(): NotificationItem[] {
    return this.items.map((item) => ({ ...item }));
  }

  markRead(req: MarkNotificationsReadRequest): string[] {
    const idSet = req.ids && req.ids.length > 0 ? new Set(req.ids) : null;
    const changed: string[] = [];

    for (const item of this.items) {
      if (item.read) continue;
      const matches =
        Boolean(req.all) ||
        (idSet !== null && idSet.has(item.id)) ||
        (Boolean(req.conversationId) && item.conversationId === req.conversationId) ||
        (Boolean(req.sessionId) && item.sessionId === req.sessionId);
      if (matches) {
        item.read = true;
        changed.push(item.id);
      }
    }

    if (changed.length > 0) {
      this.broadcast({ type: 'read', ids: changed });
    }
    return changed;
  }

  subscribe(listener: NotificationListener): () => void {
    listener({ type: 'snapshot', notifications: this.list() });
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(ev: NotificationStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // Ignore broken socket listeners
      }
    }
  }
}
