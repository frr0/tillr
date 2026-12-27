import type { StreamEventPayload } from '@tillr/shared';
import type { SessionEventContext } from './sessions/sessionManager.js';

/** Longer than the time Claude takes to resume after its last agent reports. */
const SETTLE_MS = 4_000;
const POLL_MS = 250;

export interface CompletionNotifierOptions {
  /** Work that will make the agent resume by itself: its end is followed by a settle delay. */
  hasPendingWork: (sessionId: string) => boolean;
  /** Automatic follow-ups (verification, handoff): they hold the notification without a settle delay. */
  hasPendingFollowUp: (sessionId: string) => boolean;
  notify: (ctx: SessionEventContext, preview: string) => void;
  settleMs?: number;
  pollMs?: number;
}

interface PendingCompletion {
  ctx: SessionEventContext;
  preview: string;
  /** Not before this time, so an agent about to resume is not reported as finished. */
  notBefore: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Turns `turn_complete` events into one notification per finished chat: a completion is held while
 * the chat still has work to do, and dropped when another turn makes it obsolete.
 */
export class CompletionNotifier {
  private readonly pending = new Map<string, PendingCompletion>();
  /** Chats running a handoff note turn, whose end is not a completion of the chat. */
  private readonly noteTurns = new Set<string>();

  constructor(private readonly options: CompletionNotifierOptions) {}

  onEvent(ctx: SessionEventContext, event: StreamEventPayload): void {
    switch (event.type) {
      case 'turn_complete':
        if (this.noteTurns.delete(ctx.sessionId)) break;
        this.complete({ ...ctx, conversationId: event.conversationId ?? ctx.conversationId }, ctx.lastAssistantText);
        break;
      case 'status_change':
        // `idle` without turn_complete: the turn was cancelled or its process died.
        if (event.status === 'idle') this.discard(ctx.sessionId);
        break;
      // A new turn reports its own completion; after a handoff the new chat does.
      case 'user_message':
        if (event.source === 'handoff') {
          // Keep what is held: it is reported if the handoff fails.
          this.noteTurns.add(ctx.sessionId);
          break;
        }
        this.discard(ctx.sessionId);
        break;
      case 'rewound':
      case 'handoff_completed':
        this.discard(ctx.sessionId);
        break;
    }
  }

  /** Reports the chat as finished once it has nothing left to do, replacing an earlier held completion. */
  complete(ctx: SessionEventContext, preview: string): void {
    const previous = this.pending.get(ctx.sessionId);
    this.discard(ctx.sessionId);
    const entry: PendingCompletion = {
      ctx: { ...ctx, conversationId: ctx.conversationId ?? previous?.ctx.conversationId },
      preview,
      notBefore: previous?.notBefore ?? 0,
    };
    this.pending.set(ctx.sessionId, entry);
    this.check(entry);
  }

  discard(sessionId: string): void {
    this.noteTurns.delete(sessionId);
    const entry = this.pending.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(sessionId);
  }

  dispose(): void {
    for (const id of [...this.pending.keys()]) this.discard(id);
    this.noteTurns.clear();
  }

  private check(entry: PendingCompletion): void {
    const id = entry.ctx.sessionId;
    const now = Date.now();
    if (this.options.hasPendingWork(id)) entry.notBefore = now + (this.options.settleMs ?? SETTLE_MS);
    if (now >= entry.notBefore && !this.options.hasPendingFollowUp(id)) {
      this.pending.delete(id);
      this.options.notify(entry.ctx, entry.preview);
      return;
    }
    entry.timer = setTimeout(() => this.check(entry), this.options.pollMs ?? POLL_MS);
    entry.timer.unref?.();
  }
}
