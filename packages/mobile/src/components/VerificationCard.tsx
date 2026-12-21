import { useEffect, useState } from 'react';
import type { StreamEventPayload, VerificationResult } from '@shellgui/shared';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';
import { BottomSheet } from './BottomSheet';

type VerificationEvent = Extract<StreamEventPayload, { type: 'verification' }>;

/**
 * One card in the chat flow. `run` entries follow a single verification run
 * (running → passed | failed | cancelled); `gave_up` entries are standalone.
 *
 * `attempt` is the number of follow-up retries already sent when the run started
 * (0 for the first run). The daemon's follow-up text says `attempt ${attempt + 1}/${maxRetries}`.
 */
export interface VerificationEntry {
  id: string;
  /** Seq of the last event applied to this entry (used to ignore replayed events). */
  seq: number;
  kind: 'run' | 'gave_up';
  phase: 'running' | 'passed' | 'failed' | 'cancelled';
  attempt: number;
  maxRetries: number;
  results: VerificationResult[];
  reason?: string;
  /** The supervisor sent the failure to the agent as a follow-up message. */
  sentToAgent: boolean;
  afterMessageCount: number;
}

/** Latest supervisor state, for the settings-bar chip. */
export interface LiveVerification {
  phase: 'running' | 'passed' | 'failed' | 'gave_up';
  attempt: number;
  maxRetries: number;
}

export function applyVerificationEvent(
  entries: VerificationEntry[],
  ev: VerificationEvent,
  seq: number,
  afterMessageCount: number,
): VerificationEntry[] {
  if (ev.phase === 'skipped') return entries;
  if (entries.some((entry) => entry.seq >= seq)) return entries;
  const base = { attempt: ev.attempt, maxRetries: ev.maxRetries, results: ev.results, sentToAgent: false, afterMessageCount };
  if (ev.phase === 'running') {
    return [...entries, { ...base, id: `verification-${seq}`, seq, kind: 'run', phase: 'running' }];
  }
  if (ev.phase === 'gave_up') {
    const settled = entries.map((entry) => (
      entry.kind === 'run' && entry.phase === 'running' ? { ...entry, phase: 'cancelled' as const, seq } : entry
    ));
    return [...settled, { ...base, id: `verification-${seq}`, seq, kind: 'gave_up', phase: 'failed', reason: ev.reason }];
  }
  const phase = ev.phase;
  const index = entries.map((entry) => entry.kind === 'run' && entry.phase === 'running').lastIndexOf(true);
  if (index < 0) {
    return [...entries, { ...base, id: `verification-${seq}`, seq, kind: 'run', phase }];
  }
  return entries.map((entry, i) => (i === index ? { ...entry, ...base, id: entry.id, afterMessageCount: entry.afterMessageCount, seq, phase } : entry));
}

/** Marks the latest failed run as followed up by a supervisor message. */
export function markSupervisorFollowUp(entries: VerificationEntry[]): VerificationEntry[] {
  const index = entries.map((entry) => entry.kind === 'run' && entry.phase === 'failed').lastIndexOf(true);
  if (index < 0 || entries[index].sentToAgent) return entries;
  return entries.map((entry, i) => (i === index ? { ...entry, sentToAgent: true } : entry));
}

export function deriveLiveVerification(entries: VerificationEntry[]): LiveVerification | null {
  const last = entries[entries.length - 1];
  if (!last) return null;
  const phase = last.kind === 'gave_up' || last.phase === 'cancelled' ? 'gave_up' : last.phase;
  return { phase, attempt: last.attempt, maxRetries: last.maxRetries };
}

export function gaveUpReasonText(reason?: string): string {
  if (!reason) return 'stopped';
  const quota = /^quota_(\d+(?:\.\d+)?)_below_(\d+(?:\.\d+)?)$/.exec(reason);
  if (quota) return `quota ${quota[1]}% < ${quota[2]}%`;
  switch (reason) {
    case 'max_retries': return 'max retries reached';
    case 'stall_repeated_failure': return 'same error twice';
    case 'stall_no_file_changes': return 'fix turn changed no files';
    case 'stall_no_activity': return 'no activity for 10 min';
    case 'interrupted': return 'interrupted';
    case 'follow_up_failed': return 'could not send the follow-up';
    default: return reason;
  }
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
}

function useIsNarrow(): boolean {
  const query = '(max-width: 639px)';
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [narrow, setNarrow] = useState(read);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener?.('change', onChange);
    return () => media.removeEventListener?.('change', onChange);
  }, []);
  return narrow;
}

function OutputTail({ text }: { text: string }) {
  return (
    <pre
      tabIndex={0}
      aria-label="Command output"
      className="max-h-56 overflow-auto rounded-lg border border-white/[0.06] bg-black/40 p-2 font-mono text-[11px] leading-snug text-zinc-300 whitespace-pre"
    >
      {text.trim() ? text : '(no output)'}
    </pre>
  );
}

function ResultRow({ result, narrow }: { result: VerificationResult; narrow: boolean }) {
  const [open, setOpen] = useState(false);
  const failed = result.exitCode !== 0;
  const expandable = failed;
  const label = (
    <>
      <span className="min-w-0 flex-1 truncate font-mono text-zinc-200">{result.command}</span>
      {failed && <span className="shrink-0 text-red-300">exit {result.exitCode}</span>}
      <span className="shrink-0 text-zinc-500">{formatDuration(result.durationMs)}</span>
      {expandable && (open ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />)}
    </>
  );
  return (
    <div>
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} output of ${result.command}`}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-2 py-1 text-left text-xs text-zinc-400"
        >
          {label}
        </button>
      ) : (
        <div className="flex w-full items-center gap-2 py-1 text-xs text-zinc-400">{label}</div>
      )}
      {expandable && open && !narrow && <OutputTail text={result.outputTail} />}
      {expandable && narrow && (
        <BottomSheet open={open} onClose={() => setOpen(false)} title={result.command} subtitle={`exit ${result.exitCode} · ${formatDuration(result.durationMs)}`}>
          <div className="p-3"><OutputTail text={result.outputTail} /></div>
        </BottomSheet>
      )}
    </div>
  );
}

const SHELL = 'rounded-2xl border bg-[#111113] px-3.5 py-2.5 text-sm';

interface VerificationCardProps {
  entry: VerificationEntry;
  sessionId: string;
  client: Pick<ShellGuiClient, 'cancelSupervisor' | 'runSupervisor'>;
}

export function VerificationCard({ entry, sessionId, client }: VerificationCardProps) {
  const narrow = useIsNarrow();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const counter = entry.attempt > 0 ? (
    <span className="shrink-0 text-[11px] text-zinc-500" title="Retries sent to the agent">
      retry {entry.attempt}/{entry.maxRetries}
    </span>
  ) : null;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message || 'Request failed');
    } finally {
      setBusy(false);
    }
  };

  if (entry.kind === 'gave_up') {
    const failedResults = entry.results.filter((r) => r.exitCode !== 0);
    const shown = failedResults.length ? failedResults : entry.results;
    return (
      <div role="status" className={`${SHELL} border-amber-400/25`} data-testid="verification-card" data-phase="gave_up">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-amber-200">⚠ Supervisor stopped: {gaveUpReasonText(entry.reason)}</span>
          {counter}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => client.runSupervisor(sessionId))}
            className="rounded-full border border-white/[0.1] px-3 py-1 text-xs text-zinc-100 hover:bg-white/[0.06] disabled:opacity-50"
          >
            Retry now
          </button>
          {shown.length > 0 && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="rounded-full border border-white/[0.1] px-3 py-1 text-xs text-zinc-300 hover:bg-white/[0.06]"
            >
              {expanded ? 'Hide output' : 'Show output'}
            </button>
          )}
        </div>
        {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
        {expanded && !narrow && (
          <div className="mt-2 space-y-2">
            {shown.map((r, i) => (
              <div key={`${r.command}-${i}`}>
                <div className="mb-1 font-mono text-xs text-zinc-400">{r.command}</div>
                <OutputTail text={r.outputTail} />
              </div>
            ))}
          </div>
        )}
        {narrow && (
          <BottomSheet open={expanded} onClose={() => setExpanded(false)} title="Verification output">
            <div className="space-y-3 p-3">
              {shown.map((r, i) => (
                <div key={`${r.command}-${i}`}>
                  <div className="mb-1 font-mono text-xs text-zinc-400">{r.command}</div>
                  <OutputTail text={r.outputTail} />
                </div>
              ))}
            </div>
          </BottomSheet>
        )}
      </div>
    );
  }

  if (entry.phase === 'running') {
    return (
      <div role="status" className={`${SHELL} border-white/[0.06]`} data-testid="verification-card" data-phase="running">
        <div className="flex items-center gap-2 text-zinc-300">
          <Loader2 className="w-4 h-4 shrink-0 animate-spin" aria-hidden="true" />
          <span className="min-w-0 flex-1">⏳ Verifying…</span>
          {counter}
        </div>
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={() => void act(() => client.cancelSupervisor(sessionId))}
            className="rounded-full border border-white/[0.1] px-3 py-1 text-xs text-zinc-100 hover:bg-white/[0.06] disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
        {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
      </div>
    );
  }

  if (entry.phase === 'cancelled') {
    return (
      <div role="status" className={`${SHELL} border-white/[0.06] text-xs text-zinc-500`} data-testid="verification-card" data-phase="cancelled">
        Verification cancelled
      </div>
    );
  }

  if (entry.phase === 'passed') {
    const summary = entry.results.map((r) => `${r.command} ${formatDuration(r.durationMs)} ✔`).join(' · ');
    return (
      <div className={`${SHELL} border-emerald-400/25`} data-testid="verification-card" data-phase="passed">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label="Verification passed"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center gap-2 text-left"
        >
          <span className="min-w-0 flex-1 text-emerald-300">✔ Verification passed</span>
          {counter}
          {expanded ? <ChevronDown className="w-3.5 h-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0 text-zinc-500" />}
        </button>
        {expanded ? (
          <div className="mt-1.5 divide-y divide-white/[0.04]">
            {entry.results.map((r, i) => <ResultRow key={`${r.command}-${i}`} result={r} narrow={narrow} />)}
          </div>
        ) : (
          summary && <p className="mt-1 truncate text-xs text-zinc-500">{summary}</p>
        )}
      </div>
    );
  }

  return (
    <div className={`${SHELL} border-red-400/25`} data-testid="verification-card" data-phase="failed">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-red-300">✖ Verification failed</span>
        {counter}
      </div>
      <div className="mt-1.5 divide-y divide-white/[0.04]">
        {entry.results.map((r, i) => <ResultRow key={`${r.command}-${i}`} result={r} narrow={narrow} />)}
      </div>
      {entry.sentToAgent && (
        <p className="mt-1.5 text-xs text-zinc-500">
          ↻ Sent to the agent (attempt {entry.attempt + 1}/{entry.maxRetries})
        </p>
      )}
    </div>
  );
}
