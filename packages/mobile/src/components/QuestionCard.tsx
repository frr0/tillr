import { useRef, useState } from 'react';
import type { ResolveMcpRequestBody, SequencedEvent } from '@tillr/shared';

export type QuestionRequest = Extract<SequencedEvent['event'], { type: 'user_question' }> & {
  timestamp: string;
  seq: number;
};

/** Taps within this window after a question appears are ignored (guards against stray taps). */
export const QUESTION_ARM_MS = 700;

export function QuestionCard({
  request,
  onResolve,
  onNotFound,
}: {
  request: QuestionRequest;
  onResolve: (requestId: string, body: ResolveMcpRequestBody) => Promise<unknown>;
  onNotFound: (requestId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const busyRef = useRef(false);
  const shownRef = useRef<{ id: string; at: number } | null>(null);
  if (shownRef.current?.id !== request.requestId) {
    shownRef.current = { id: request.requestId, at: Date.now() };
  }
  const isArmed = () => Date.now() - (shownRef.current?.at ?? 0) >= QUESTION_ARM_MS;
  const multi = request.multiSelect === true;
  const title =
    request.questionIndex !== undefined &&
    request.questionTotal !== undefined &&
    request.questionTotal > 1
      ? `Question from the agent (${request.questionIndex}/${request.questionTotal})`
      : 'Question from the agent';

  const toggle = (option: string) => {
    if (!isArmed()) return;
    setSelected((prev) => (prev.includes(option) ? prev.filter((o) => o !== option) : [...prev, option]));
  };

  const submit = () => {
    if (!multi) return answer(text);
    const labels = (request.options ?? []).filter((o) => selected.includes(o));
    const other = text.trim();
    return answer([...labels, ...(other ? [other] : [])].join(', '));
  };
  const canSend = multi ? selected.length > 0 || text.trim().length > 0 : text.trim().length > 0;

  const answer = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || busyRef.current || !isArmed()) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onResolve(request.requestId, { answer: trimmed });
      // Stay busy on success: the card closes on mcp_request_resolved.
      return;
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404 || (err instanceof Error && err.message === 'HTTP 404')) {
        onNotFound(request.requestId);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to send answer.');
      }
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="question-card"
      aria-label={title}
      className="mx-3 mb-2 rounded-2xl border border-white/[0.06] bg-[#222226] px-3.5 py-3"
    >
      <h2 className="text-sm font-medium text-[#f4f4f5]">❓ {title}</h2>
      <p className="mt-1 whitespace-pre-wrap text-sm text-[#f4f4f5]">{request.question}</p>
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {error}
        </p>
      )}
      {request.options && request.options.length > 0 && (
        <div className="mt-3 flex flex-col gap-2">
          {request.options.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => (multi ? toggle(option) : void answer(option))}
              disabled={busy}
              {...(multi ? { 'aria-pressed': selected.includes(option) } : {})}
              className={`min-h-11 rounded-xl border px-3 text-left text-sm font-medium text-[#f4f4f5] transition-colors disabled:opacity-60 ${
                multi && selected.includes(option)
                  ? 'border-white/30 bg-white/[0.14] hover:bg-white/[0.18]'
                  : 'border-white/[0.06] bg-white/[0.04] hover:bg-white/[0.08]'
              }`}
            >
              {multi && <span aria-hidden="true" className="mr-2">{selected.includes(option) ? '✓' : '○'}</span>}
              {option}
            </button>
          ))}
        </div>
      )}
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Other answer…"
          aria-label="Other answer"
          disabled={busy}
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-white/[0.06] bg-black/20 px-3 text-sm text-[#f4f4f5] placeholder:text-zinc-500 disabled:opacity-60"
        />
        <button
          type="submit"
          aria-label="Send answer"
          disabled={busy || !canSend}
          className="min-h-11 shrink-0 rounded-xl border border-white/[0.06] bg-white/[0.04] px-4 text-sm font-medium text-[#f4f4f5] transition-colors hover:bg-white/[0.08] disabled:opacity-60"
        >
          Send
        </button>
      </form>
    </section>
  );
}
