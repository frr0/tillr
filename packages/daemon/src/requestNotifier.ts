import type { StreamEventPayload } from '@tillr/shared';
import type { NotificationStore } from './notifications.js';
import type { SessionEventContext } from './sessions/sessionManager.js';

interface SessionState {
  /** Notification of each open approval/question, by requestId. */
  requests: Map<string, string>;
  /** A `user_question` was seen this turn. */
  asked: boolean;
  /** Last `question_options` notification of this turn not yet tied to a request. */
  optionsId?: string;
}

/** Notifies when the agent blocks on an approval or a question, and clears it once resolved. */
export class RequestNotifier {
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly store: NotificationStore) {}

  onEvent(ctx: SessionEventContext, event: StreamEventPayload): void {
    switch (event.type) {
      case 'approval_requested':
        // Only the action: details and preview may carry secrets from the tool input.
        this.state(ctx.sessionId).requests.set(event.requestId, this.push(ctx, event.action));
        break;
      case 'user_question': {
        const state = this.state(ctx.sessionId);
        state.asked = true;
        if ((event.questionIndex ?? 1) > 1) break;
        // agy reports one question as both events: reuse the `question_options` notification.
        const unread = this.store.list().some((n) => n.id === state.optionsId && !n.read);
        state.requests.set(event.requestId, unread ? state.optionsId! : this.push(ctx, event.question));
        state.optionsId = undefined;
        break;
      }
      case 'question_options': {
        const state = this.state(ctx.sessionId);
        // Retired options: a later question is a new one.
        if (event.options.length === 0) state.optionsId = undefined;
        if (event.options.length === 0 || state.asked) break;
        state.optionsId = this.push(ctx, event.options.map((o) => o.label).join(' · '));
        break;
      }
      case 'mcp_request_resolved': {
        const requests = this.sessions.get(ctx.sessionId)?.requests;
        const id = requests?.get(event.requestId);
        if (!id) break;
        requests!.delete(event.requestId);
        this.store.markRead({ ids: [id] });
        break;
      }
      case 'user_message': {
        const state = this.sessions.get(ctx.sessionId);
        if (!state) break;
        state.asked = false;
        state.optionsId = undefined;
        break;
      }
    }
  }

  discard(sessionId: string): void {
    const ids = [...(this.sessions.get(sessionId)?.requests.values() ?? [])];
    this.sessions.delete(sessionId);
    if (ids.length > 0) this.store.markRead({ ids });
  }

  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { requests: new Map(), asked: false };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private push(ctx: SessionEventContext, preview: string): string {
    return this.store.push({
      sessionId: ctx.sessionId,
      conversationId: ctx.conversationId,
      agent: ctx.agent,
      cwd: ctx.cwd,
      projectCwd: ctx.projectCwd,
      preview,
      kind: 'question',
    }).id;
  }
}
