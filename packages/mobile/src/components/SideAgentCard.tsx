import { useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import type { ChatMessage, SideAgentInfo, StreamEventPayload } from '@tillr/shared';
import type { TillrClient } from '../api/client';
import { MessageBubble } from './MessageBubble';
import { Linkify } from './Linkify';
import { BUTTON, DiscardConfirm, TextSheet, formatElapsed, useNow } from './DelegationCard';

type SideEvent = Extract<StreamEventPayload, { type: 'side_started' | 'side_progress' | 'side_finished' }>;

export interface SideEntry extends SideAgentInfo {
  discarded: boolean;
  afterMessageCount: number;
  /** Last manual expand/collapse, and whether the agent was still running then. */
  toggled?: { open: boolean; running: boolean };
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

export function toggleSide(state: SideState, id: string, toggled: SideEntry['toggled']): SideState {
  return { ...state, entries: state.entries.map((entry) => (entry.id === id ? { ...entry, toggled } : entry)) };
}

interface SideAgentCardProps {
  entry: SideEntry;
  sessionId: string;
  client: Pick<TillrClient, 'cancelSide' | 'sideDiff' | 'discardSideWorktree'>;
  onDiscarded?: (sideId: string) => void;
  onToggle?: (sideId: string, toggled: NonNullable<SideEntry['toggled']>) => void;
  onOpenLink?: (href: string) => void;
}

export function SideAgentCard({ entry, sessionId, client, onDiscarded, onToggle, onOpenLink }: SideAgentCardProps) {
  const running = entry.status === 'running';
  const now = useNow(running);
  const [toggled, setToggled] = useState(entry.toggled);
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

  // Open while running, collapsed once settled; a choice made while running only lasts that long if it was "open".
  const expanded = toggled ? toggled.open && (running || !toggled.running) : running;
  const toggle = () => {
    const next = { open: !expanded, running };
    setToggled(next);
    onToggle?.(entry.id, next);
  };

  const prompt = entry.text.trim() || '[image]';
  const failure = running || entry.status === 'done'
    ? null
    : entry.error || (entry.status === 'cancelled' ? 'Cancelled' : 'Parallel agent failed');
  const fileCount = `${files} ${files === 1 ? 'file' : 'files'}`;
  const label = [`Parallel message, ${entry.status}`, elapsed, failure, files > 0 ? fileCount : null]
    .filter(Boolean).join(', ') + `: ${prompt}`;
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <section
      aria-label={`Parallel message: ${entry.text || 'image'}`}
      className={`${expanded ? 'rounded-card' : 'rounded-full'} overflow-hidden border border-default bg-subtle text-xs`}
      data-testid="side-card"
      data-phase={entry.status}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={label}
        onClick={toggle}
        className="flex min-h-11 w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-elevated"
      >
        <Chevron className="h-3.5 w-3.5 shrink-0 text-dim" />
        {running && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-body" />}
        {entry.status === 'done' && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />}
        {!running && entry.status !== 'done' && <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger" />}
        <span className="min-w-0 flex-1 truncate text-body">{prompt}</span>
        <span className="shrink-0 tabular-nums text-dim">{elapsed}</span>
        {!expanded && failure && <span className="max-w-[40%] shrink-0 truncate text-danger">· {failure}</span>}
        {!expanded && files > 0 && <span className="shrink-0 text-dim">· {fileCount}</span>}
      </button>

      {expanded && (
        <div className="border-t border-default px-3.5 py-2.5 text-sm">
          <p className="whitespace-pre-wrap break-words text-xs text-muted"><Linkify text={prompt} /></p>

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
              {failure && <p className="mt-1.5 break-words text-xs text-danger"><Linkify text={failure} /></p>}
              {files > 0 && (
                <>
                  <p className="mt-1.5 truncate font-mono text-[11px] text-dim">
                    {fileCount} changed{gone ? ' · discarded' : ` · ${entry.branch}`}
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
        </div>
      )}
      {error && <p role="alert" className="break-words px-3.5 pb-2.5 text-xs text-danger">{error}</p>}
      <TextSheet open={diff !== null} onClose={() => setDiff(null)} title="Parallel agent diff" subtitle={entry.branch} label="Diff" text={diff?.text ?? null} />
    </section>
  );
}
