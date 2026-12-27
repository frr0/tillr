import { useEffect, useState } from 'react';
import type { StreamEventPayload, ToolCallBlock } from '@tillr/shared';
import type { TillrClient } from '../api/client';
import { BottomSheet } from './BottomSheet';
import { Linkify } from './Linkify';

type DelegationEvent = Extract<
  StreamEventPayload,
  { type: 'delegation_started' | 'delegation_progress' | 'delegation_finished' }
>;

/** One delegation on the parent session, built from its delegation_* events. */
export interface DelegationEntry {
  id: string;
  /** Seq of the last event applied (used to ignore replayed events). */
  seq: number;
  agent: 'claude' | 'codex' | 'agy';
  task: string;
  branch: string;
  worktreePath: string;
  startedAt: string;
  phase: 'running' | 'done' | 'failed' | 'cancelled';
  activity?: string;
  summary?: string;
  error?: string;
  changedFiles: string[];
  endedAt?: string;
  /** The worktree was discarded; log/diff are no longer available. */
  discarded: boolean;
  afterMessageCount: number;
}

export function applyDelegationEvent(
  entries: DelegationEntry[],
  ev: DelegationEvent,
  seq: number,
  afterMessageCount: number,
): DelegationEntry[] {
  if (ev.type === 'delegation_started') {
    if (entries.some((entry) => entry.id === ev.delegationId)) return entries;
    return [
      ...entries,
      {
        id: ev.delegationId, seq, agent: ev.agent, task: ev.task, branch: ev.branch, worktreePath: ev.worktreePath,
        startedAt: ev.startedAt, phase: 'running', changedFiles: [], discarded: false, afterMessageCount,
      },
    ];
  }
  const index = entries.findIndex((entry) => entry.id === ev.delegationId);
  if (index < 0 || entries[index].seq >= seq) return entries;
  const current = entries[index];
  const next: DelegationEntry = ev.type === 'delegation_progress'
    ? (current.phase === 'running' ? { ...current, seq, activity: ev.activity } : { ...current, seq })
    : { ...current, seq, phase: ev.status, summary: ev.summary, error: ev.error, changedFiles: ev.changedFiles, endedAt: ev.endedAt };
  return entries.map((entry, i) => (i === index ? next : entry));
}

export function markDelegationDiscarded(entries: DelegationEntry[], id: string): DelegationEntry[] {
  return entries.map((entry) => (entry.id === id ? { ...entry, discarded: true } : entry));
}

/** True for the helm `delegate` tool call, whatever MCP prefix the agent CLI adds. */
export function isDelegateTool(tool: ToolCallBlock): boolean {
  return /(^|[^a-z0-9])delegate$/i.test(tool.name);
}

/** The generic tool card is redundant when a delegation card exists for the same call. */
export function isDelegateToolCovered(tool: ToolCallBlock, entries: DelegationEntry[]): boolean {
  if (entries.length === 0 || !isDelegateTool(tool)) return false;
  const input = (tool.input ?? {}) as { agent?: unknown; task?: unknown };
  return entries.some((entry) => entry.agent === input.agent && entry.task === input.task);
}

export function formatElapsed(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0;
  const total = Math.max(0, Math.floor(safe / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Plain-text rendering of the child transcript for the log sheet. */
export function formatDelegationLog(entries: Array<{ event: StreamEventPayload }>): string {
  let text = '';
  const line = () => { if (text && !text.endsWith('\n')) text += '\n'; };
  for (const { event } of entries) {
    switch (event.type) {
      case 'text_delta': text += event.text; break;
      case 'tool_use': line(); text += `▸ ${event.name}\n`; break;
      case 'tool_result': line(); text += `${event.isError ? '✕ ' : '  '}${event.output.slice(0, 500)}\n`; break;
      case 'error': line(); text += `✕ ${event.message}\n`; break;
      default: break;
    }
  }
  return text.trim();
}

export const SHELL = 'rounded-2xl border bg-[#111113] px-3.5 py-2.5 text-sm';
export const BUTTON = 'rounded-full border border-white/[0.1] px-3 py-1 text-xs text-zinc-100 hover:bg-white/[0.06] disabled:opacity-50';

type DelegationClient = Pick<
  TillrClient,
  'cancelDelegation' | 'getDelegationLog' | 'getDelegationDiff' | 'discardDelegation'
>;

export function DiscardConfirm({ busy, onConfirm, onKeep }: { busy: boolean; onConfirm: () => void; onKeep: () => void }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <span className="text-xs text-zinc-300">Discard worktree and branch?</span>
      <button type="button" disabled={busy} onClick={onConfirm} className={`${BUTTON} border-red-400/40 text-red-200`}>Confirm</button>
      <button type="button" onClick={onKeep} className={BUTTON}>Keep</button>
    </div>
  );
}

/** Sheet with preformatted text; `null` means still loading. */
export function TextSheet({ open, onClose, title, subtitle, label, text }: {
  open: boolean; onClose: () => void; title: string; subtitle?: string; label: string; text: string | null;
}) {
  return (
    <BottomSheet open={open} onClose={onClose} title={title} subtitle={subtitle}>
      <pre
        tabIndex={0}
        aria-label={label}
        className="max-h-[60vh] overflow-auto p-3 font-mono text-[11px] leading-snug text-zinc-300 whitespace-pre"
      >
        {text === null ? 'Loading…' : text.trim() ? text : '(empty)'}
      </pre>
    </BottomSheet>
  );
}

interface DelegationCardProps {
  entry: DelegationEntry;
  sessionId: string;
  client: DelegationClient;
  onDiscarded?: (delegationId: string) => void;
}

export function DelegationCard({ entry, sessionId, client, onDiscarded }: DelegationCardProps) {
  const running = entry.phase === 'running';
  const now = useNow(running);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [sheet, setSheet] = useState<{ kind: 'log' | 'diff'; text: string | null } | null>(null);

  const startedMs = Date.parse(entry.startedAt);
  const endMs = entry.endedAt ? Date.parse(entry.endedAt) : now;
  const elapsed = formatElapsed(endMs - startedMs);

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

  const openSheet = (kind: 'log' | 'diff') => {
    setSheet({ kind, text: null });
    void act(async () => {
      try {
        const text = kind === 'log'
          ? formatDelegationLog((await client.getDelegationLog(sessionId, entry.id)).events)
          : (await client.getDelegationDiff(sessionId, entry.id)).diff;
        setSheet((previous) => (previous?.kind === kind ? { kind, text } : previous));
      } catch (err) {
        setSheet(null);
        throw err;
      }
    });
  };

  const discard = () => {
    setConfirmDiscard(false);
    void act(async () => {
      await client.discardDelegation(sessionId, entry.id);
      onDiscarded?.(entry.id);
    });
  };

  const border = running ? 'border-white/[0.06]' : entry.phase === 'done' ? 'border-emerald-400/25' : 'border-red-400/25';
  const statusText = running
    ? `● running ${elapsed}`
    : entry.phase === 'done' ? `✓ done ${elapsed}` : `✕ ${entry.phase} ${elapsed}`;
  const statusColor = running ? 'text-zinc-300' : entry.phase === 'done' ? 'text-emerald-300' : 'text-red-300';
  const worktreeGone = entry.discarded;

  return (
    <div className={`${SHELL} ${border}`} data-testid="delegation-card" data-phase={entry.phase} role={running ? 'status' : undefined}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-zinc-200">⇄ Delegate → {entry.agent}</span>
        <span className={`shrink-0 text-xs ${statusColor}`}>{statusText}</span>
      </div>
      <p className="mt-1 break-words text-xs text-zinc-400">“<Linkify text={entry.task} />”</p>

      {running ? (
        <>
          <p className="mt-1 truncate font-mono text-[11px] text-zinc-500">worktree: {entry.branch}</p>
          {entry.activity && <p className="mt-1 truncate text-xs text-zinc-400">▸ last activity: <Linkify text={entry.activity} /></p>}
          <div className="mt-2 flex justify-end">
            <button type="button" disabled={busy} onClick={() => void act(() => client.cancelDelegation(sessionId, entry.id))} className={BUTTON}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          {entry.phase === 'done' ? (
            entry.summary && <p className="mt-1.5 whitespace-pre-wrap break-words text-xs text-zinc-300">Summary: <Linkify text={entry.summary} /></p>
          ) : (
            <p className="mt-1.5 break-words text-xs text-red-300"><Linkify text={entry.error || (entry.phase === 'cancelled' ? 'Cancelled' : 'Delegation failed')} /></p>
          )}
          <p className="mt-1 truncate font-mono text-[11px] text-zinc-500">
            {entry.changedFiles.length} {entry.changedFiles.length === 1 ? 'file' : 'files'} changed · {entry.branch}
            {worktreeGone ? ' · discarded' : ''}
          </p>
          {confirmDiscard ? (
            <DiscardConfirm busy={busy} onConfirm={discard} onKeep={() => setConfirmDiscard(false)} />
          ) : (
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={busy || worktreeGone} onClick={() => openSheet('log')} className={BUTTON}>View log</button>
              <button type="button" disabled={busy || worktreeGone} onClick={() => openSheet('diff')} className={BUTTON}>View diff</button>
              <button type="button" disabled={busy || worktreeGone} onClick={() => setConfirmDiscard(true)} className={BUTTON}>Discard worktree</button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
      <TextSheet
        open={sheet !== null}
        onClose={() => setSheet(null)}
        title={sheet?.kind === 'diff' ? 'Delegation diff' : 'Delegation log'}
        subtitle={entry.branch}
        label={sheet?.kind === 'diff' ? 'Diff' : 'Log'}
        text={sheet?.text ?? null}
      />
    </div>
  );
}
