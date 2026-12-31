import { useRef, useState } from 'react';
import type { ResolveMcpRequestBody, SequencedEvent } from '@tillr/shared';

export type ApprovalRequest = Extract<SequencedEvent['event'], { type: 'approval_requested' }> & {
  timestamp: string;
  seq: number;
};

export function ApprovalCard({
  request,
  position,
  total,
  onResolve,
  onNotFound,
}: {
  request: ApprovalRequest;
  position: number;
  total: number;
  onResolve: (requestId: string, body: ResolveMcpRequestBody) => Promise<unknown>;
  onNotFound: (requestId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  // Browser confirmations name the element and site in `action`, not in the tool name.
  const isBrowser = request.tool === 'browser_click' || request.tool === 'browser_type';

  const resolve = async (body: ResolveMcpRequestBody) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onResolve(request.requestId, body);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404 || (err instanceof Error && err.message === 'HTTP 404')) {
        onNotFound(request.requestId);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to resolve permission request.');
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="approval-card"
      aria-label="Permission request"
      className="mx-3 mb-2 rounded-card border border-default bg-surface px-3.5 py-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate text-sm font-medium text-primary dot before:bg-warning">
          🔐 Permission request · {request.tool ?? request.action}
        </h2>
        {total > 1 && (
          <span className="shrink-0 rounded-full bg-elevated px-2 py-0.5 text-xs text-muted">
            {position} of {total}
          </span>
        )}
      </div>
      {isBrowser && (
        <p className="mt-1 text-xs font-medium text-body break-words [overflow-wrap:anywhere]">
          {request.action}
        </p>
      )}
      {request.details && (
        <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-body">
          {request.details}
        </p>
      )}
      {request.preview && (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-body">
          {request.preview}
        </pre>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="approval-actions mt-3">
        <button
          type="button"
          onClick={() => void resolve({ decision: 'deny' })}
          disabled={busy}
          className="min-h-11 rounded-full border border-danger/30 bg-danger/15 px-3 text-sm font-medium text-danger transition-colors hover:bg-danger/25 disabled:opacity-60"
        >
          Deny
        </button>
        <button
          type="button"
          onClick={() => void resolve({ decision: 'approve' })}
          disabled={busy}
          className="min-h-11 rounded-full bg-accent px-3 text-sm font-medium text-on-accent transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          Allow once
        </button>
        {request.sessionGrantable && (
          <button
            type="button"
            onClick={() => void resolve({ decision: 'approve_session' })}
            disabled={busy}
            className="min-h-11 rounded-full border border-strong bg-accent-soft px-3 text-sm font-medium text-primary transition-colors hover:bg-(--border-color-strong) disabled:opacity-60"
          >
            {isBrowser ? 'Allow on this site' : 'Allow session'}
          </button>
        )}
      </div>
    </section>
  );
}
