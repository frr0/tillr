import { useState } from 'react';
import type { ChatMessage, SideAgentInfo, StreamEventPayload } from '@tillr/shared';
import type { TillrClient } from '../api/client';
import { MessageBubble } from './MessageBubble';
import { BUTTON, DiscardConfirm, SHELL, TextSheet, formatElapsed, useNow } from './DelegationCard';

type SideEvent = Extract<StreamEventPayload, { type: 'side_started' | 'side_progress' | 'side_finished' }>;

export interface SideEntry extends SideAgentInfo {
  discarded: boolean;
  afterMessageCount: number;
}

export interface SideState {
  entries: SideEntry[];
  /** Output that arrived before the agent's start event. */
  early: Record<string, string>;
}

/** Cards already known to the daemon, placed after the messages that preceded them. */
export function initSideState(sides: SideAgentInfo[] = [], messages: ChatMessage[] = []): SideState {
  const entries: SideEntry[] = [];
  for (const side of sides) {
    if (entries.some((entry) => entry.id === side.id)) continue;
    const startedAt = Date.parse(side.startedAt);
    const afterMessageCount = messages.filter((message) => !(Date.parse(message.createdAt) > startedAt)).length;
    entries.push({ ...side, discarded: false, afterMessageCount });
  }
  return { entries, early: {} };
}

export function applySideEvent(state: SideState, ev: SideEvent, afterMessageCount: number): SideState {
  const id = ev.type === 'side_progress' ? ev.id : ev.side.id;
  const current = state.entries.find((entry) => entry.id === id);
  const replace = (next: SideEntry): SideState => ({
    ...state,
    entries: state.entries.map((entry) => (entry.id === id ? next : entry)),
  });
  if (ev.type === 'side_progress') {
    if (!current) return { ...state, early: { ...state.early, [id]: ev.output } };
    return current.status === 'running' ? replace({ ...current, output: ev.output }) : state;
  }
  // A replayed event never reopens or rewrites a settled card.
  if (current) {
    if (ev.type === 'side_started' || current.status !== 'running') return state;
    return replace({ ...current, ...ev.side, output: ev.side.output || current.output });
  }
  const entry: SideEntry = { ...ev.side, output: ev.side.output || state.early[id] || '', discarded: false, afterMessageCount };
  return { ...state, entries: [...state.entries, entry] };
}

export function failRunningSides(state: SideState): SideState {
  return {
    ...state,
    entries: state.entries.map((entry) => (entry.status === 'running'
      ? { ...entry, status: 'failed', error: 'Daemon restarted', endedAt: new Date().toISOString() }
      : entry)),
  };
}

export function markSideDiscarded(state: SideState, id: string): SideState {
  return { ...state, entries: state.entries.map((entry) => (entry.id === id ? { ...entry, discarded: true } : entry)) };
}

interface SideAgentCardProps {
  entry: SideEntry;
  sessionId: string;
  client: Pick<TillrClient, 'cancelSide' | 'sideDiff' | 'discardSideWorktree'>;
  onDiscarded?: (sideId: string) => void;
  onOpenLink?: (href: string) => void;
}

export function SideAgentCard({ entry, sessionId, client, onDiscarded, onOpenLink }: SideAgentCardProps) {
  const running = entry.status === 'running';
  const now = useNow(running);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [diff, setDiff] = useState<{ text: string | null } | null>(null);

  const elapsed = formatElapsed((entry.endedAt ? Date.parse(entry.endedAt) : now) - Date.parse(entry.startedAt));
  const files = entry.filesChanged ?? 0;
  const gone = entry.discarded || !entry.branch;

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

  const openDiff = () => {
    setDiff({ text: null });
    void act(async () => {
      try {
        const { diff: text } = await client.sideDiff(sessionId, entry.id);
        setDiff((previous) => previous && { text });
      } catch (err) {
        setDiff(null);
        throw err;
      }
    });
  };

  const discard = () => {
    setConfirmDiscard(false);
    void act(async () => {
      await client.discardSideWorktree(sessionId, entry.id);
      onDiscarded?.(entry.id);
    });
  };

  const border = running ? 'border-white/[0.06]' : entry.status === 'done' ? 'border-emerald-400/25' : 'border-red-400/25';
  const statusColor = running ? 'text-zinc-300' : entry.status === 'done' ? 'text-emerald-300' : 'text-red-300';
  const statusText = running
    ? `● running ${elapsed}`
    : entry.status === 'done' ? `✓ done ${elapsed}` : `✕ ${entry.status} ${elapsed}`;

  return (
    <section
      aria-label={`Parallel message: ${entry.text || 'image'}`}
      className={`${SHELL} ${border}`}
      data-testid="side-card"
      data-phase={entry.status}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-zinc-200">⚡ Your message</span>
        <span className={`shrink-0 text-xs ${statusColor}`}>{statusText}</span>
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-xs text-zinc-400">{entry.text ? `“${entry.text}”` : '[image]'}</p>

      {entry.output && (
        <div className="mt-2 min-w-0 break-words">
          <MessageBubble
            message={{ id: `side-${entry.id}`, role: 'assistant', text: entry.output, createdAt: entry.startedAt }}
            onOpenLink={onOpenLink}
          />
        </div>
      )}

      {running ? (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            aria-label="Stop parallel message"
            disabled={busy}
            onClick={() => void act(() => client.cancelSide(sessionId, entry.id))}
            className={`${BUTTON} min-h-9 px-4`}
          >
            Stop
          </button>
        </div>
      ) : (
        <>
          {entry.status !== 'done' && (
            <p className="mt-1.5 break-words text-xs text-red-300">{entry.error || (entry.status === 'cancelled' ? 'Cancelled' : 'Parallel agent failed')}</p>
          )}
          {files > 0 && (
            <>
              <p className="mt-1.5 truncate font-mono text-[11px] text-zinc-500">
                {files} {files === 1 ? 'file' : 'files'} changed{gone ? ' · discarded' : ` · ${entry.branch}`}
              </p>
              {!gone && (confirmDiscard ? (
                <DiscardConfirm busy={busy} onConfirm={discard} onKeep={() => setConfirmDiscard(false)} />
              ) : (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" disabled={busy} onClick={openDiff} className={BUTTON}>View diff</button>
                  <button type="button" disabled={busy} onClick={() => setConfirmDiscard(true)} className={BUTTON}>Discard worktree</button>
                </div>
              ))}
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
      <TextSheet open={diff !== null} onClose={() => setDiff(null)} title="Parallel agent diff" subtitle={entry.branch} label="Diff" text={diff?.text ?? null} />
    </section>
  );
}
