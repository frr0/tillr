import type { McpRequestOutcome } from '@shellgui/shared';

export interface McpResolution {
  outcome: McpRequestOutcome;
  answer?: string;
  reason?: string;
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

  /** Returns false if the request is unknown, already resolved, or of the wrong kind. */
  resolve(sessionId: string, requestId: string, payload: McpResolution): boolean {
    const entry = this.bySession.get(sessionId)?.get(requestId);
    if (!entry) return false;
    entry.settle(payload);
    return true;
  }

  kindOf(sessionId: string, requestId: string): Pending['kind'] | undefined {
    return this.bySession.get(sessionId)?.get(requestId)?.kind;
  }

  cancelSession(sessionId: string): void {
    const map = this.bySession.get(sessionId);
    if (!map) return;
    for (const entry of [...map.values()]) entry.settle({ outcome: 'cancelled' });
  }

  cancelAll(): void {
    for (const id of [...this.bySession.keys()]) this.cancelSession(id);
  }
}
