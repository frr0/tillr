import type { McpRequestOutcome } from '@tillr/shared';

export interface McpResolution {
  outcome: McpRequestOutcome;
  answer?: string;
  reason?: string;
  scope?: 'once' | 'session';
}

interface Pending {
  kind: 'approval' | 'question';
  settle: (r: McpResolution) => void;
}

/** Tracks approval/question requests that an agent is waiting on, per session. */
export class PendingRequestRegistry {
  private readonly bySession = new Map<string, Map<string, Pending>>();

  /** Registers a request; the returned promise settles exactly once. */
  create(
    sessionId: string,
    requestId: string,
    kind: Pending['kind'],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<McpResolution> {
    return new Promise<McpResolution>((resolve) => {
      let map = this.bySession.get(sessionId);
      if (!map) {
        map = new Map();
        this.bySession.set(sessionId, map);
      }
      const owner = map;
      const finish = (r: McpResolution) => {
        if (owner.get(requestId) !== entry) return;
        owner.delete(requestId);
        if (owner.size === 0 && this.bySession.get(sessionId) === owner) this.bySession.delete(sessionId);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const entry: Pending = { kind, settle: finish };
      const timer = setTimeout(() => finish({ outcome: 'timeout', reason: 'timeout' }), timeoutMs);
      const onAbort = () => finish({ outcome: 'cancelled' });
      owner.set(requestId, entry);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Settles a request. `unknown` if it is missing or already resolved, `wrong_kind` if the payload
   * does not fit the request (approvals take approved/denied, questions take answered).
   */
  resolve(sessionId: string, requestId: string, payload: McpResolution): 'ok' | 'unknown' | 'wrong_kind' {
    const entry = this.bySession.get(sessionId)?.get(requestId);
    if (!entry) return 'unknown';
    if ((entry.kind === 'approval') !== (payload.outcome !== 'answered')) return 'wrong_kind';
    entry.settle(payload);
    return 'ok';
  }

  kindOf(sessionId: string, requestId: string): Pending['kind'] | undefined {
    return this.bySession.get(sessionId)?.get(requestId)?.kind;
  }

  /** Cancels one request without touching the others of the same session. */
  cancelRequest(sessionId: string, requestId: string): void {
    this.bySession.get(sessionId)?.get(requestId)?.settle({ outcome: 'cancelled' });
  }

  cancelSession(sessionId: string, keep?: ReadonlySet<string>): void {
    const map = this.bySession.get(sessionId);
    if (!map) return;
    for (const [requestId, entry] of [...map]) if (!keep?.has(requestId)) entry.settle({ outcome: 'cancelled' });
  }

  cancelAll(): void {
    for (const id of [...this.bySession.keys()]) this.cancelSession(id);
  }
}
