import { useState } from 'react';
import type { ResolveMcpRequestBody } from '@tillr/shared';
import type { ApprovalRequest, QuestionRequest } from '../chatState';

type Resolve = (requestId: string, body: ResolveMcpRequestBody) => Promise<unknown>;

function useResolver(requestId: string, resolve: Resolve) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (body: ResolveMcpRequestBody) => {
    setBusy(true);
    setError(undefined);
    try {
      // Stays busy on success: the card closes on `mcp_request_resolved`.
      await resolve(requestId, body);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reply');
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function ApprovalCard({ request, onResolve }: { request: ApprovalRequest; onResolve: Resolve }) {
  const { busy, error, submit } = useResolver(request.requestId, onResolve);
  return (
    <section aria-label="Permission request" className="card">
      <h2 className="break-words font-medium text-primary dot before:bg-warning">Permission request: {request.tool ?? request.action}</h2>
      {request.details && <p className="text-xs">{request.details}</p>}
      {request.preview && <pre className="code">{request.preview}</pre>}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="btn-danger" disabled={busy} onClick={() => void submit({ decision: 'deny' })}>
          Deny
        </button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void submit({ decision: 'approve' })}>
          Allow once
        </button>
        {request.sessionGrantable && (
          <button type="button" className="btn" disabled={busy} onClick={() => void submit({ decision: 'approve_session' })}>
            Allow for session
          </button>
        )}
      </div>
    </section>
  );
}

export function QuestionCard({ request, onResolve }: { request: QuestionRequest; onResolve: Resolve }) {
  const { busy, error, submit } = useResolver(request.requestId, onResolve);
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const multi = request.multiSelect === true;
  const many = (request.questionTotal ?? 1) > 1 && request.questionIndex !== undefined;
  const answer = multi
    ? [...(request.options ?? []).filter((o) => selected.includes(o)), ...(text.trim() ? [text.trim()] : [])].join(', ')
    : text.trim();
  return (
    <section aria-label="Question from the agent" className="card">
      <h2 className="font-medium text-primary">
        Question from the agent{many ? ` (${request.questionIndex}/${request.questionTotal})` : ''}
      </h2>
      <p className="whitespace-pre-wrap">{request.question}</p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="mt-2 flex flex-col gap-1">
        {request.options?.map((option) => (
          <button
            key={option}
            type="button"
            disabled={busy}
            className={selected.includes(option) ? 'btn-option-selected text-left' : 'btn-option text-left'}
            {...(multi ? { 'aria-pressed': selected.includes(option) } : {})}
            onClick={() =>
              multi
                ? setSelected((prev) => (prev.includes(option) ? prev.filter((o) => o !== option) : [...prev, option]))
                : void submit({ answer: option })
            }
          >
            {option}
          </button>
        ))}
      </div>
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (answer) void submit({ answer });
        }}
      >
        <input
          className="field min-w-0 flex-1"
          aria-label="Other answer"
          placeholder="Other answer"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="btn" disabled={busy || !answer}>
          Send answer
        </button>
      </form>
    </section>
  );
}
