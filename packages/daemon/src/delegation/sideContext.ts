import { existsSync } from 'node:fs';
import type { HarnessEvent } from '@tillr/shared';
import { historyFromLog } from '../native/historyFromLog.js';

export const SIDE_TRANSCRIPT_BUDGET = 24_000;
const MAX_MESSAGE_CHARS = 6000;
const MAX_TOOL_CHARS = 400;
const REPORT_TAG = 'tillr-side-agent-reports';
export const MAX_REPORT_SUMMARY_CHARS = 1500;
const MAX_SIDE_REPORTS = 10;
export const RESOLVED_SIDE_BUDGET = 4000;
/** Visible text of the turn tillr starts by itself; the reports are prepended to it. */
export const AUTO_REPORT_TEXT = 'Parallel agent results (automatic update, not typed by the user). This is information: '
  + 'incorporate the decisions and changed branches, do not redo the work, and reply briefly.';

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/** Drops what a `rewound` event discarded. */
function liveEvents(events: HarnessEvent[]): HarnessEvent[] {
  const live: HarnessEvent[] = [];
  for (const record of events) {
    if (record.event.type === 'rewound') {
      const cut = record.event.seq;
      for (let i = live.length - 1; i >= 0; i--) {
        const seq = live[i].sessionSeq;
        if (seq !== undefined && seq >= cut) live.splice(i, 1);
      }
    } else live.push(record);
  }
  return live;
}

/** A discarded worktree took its branch with it. */
function liveBranch(side: { branch?: string; worktreePath?: string }): string | undefined {
  return side.worktreePath && existsSync(side.worktreePath) ? side.branch : undefined;
}

/** What side agents resolved, newest kept, as one tagged block of at most about `budget` characters. */
export function resolvedSideContext(events: HarnessEvent[], budget = RESOLVED_SIDE_BUDGET): string {
  const reports = liveEvents(events).flatMap(({ event }) => {
    if (event.type !== 'side_finished') return [];
    const { side } = event;
    if (side.status === 'cancelled' || side.error === INTERRUPTED_SIDE_ERROR) return [];
    const summary = side.reportSummary ?? (side.output || side.error || '');
    return [{ id: side.id, message: side.text, status: side.status as SideReport['status'], summary, branch: liveBranch(side) }];
  });
  if (reports.length === 0) return '';
  const header = `<${REPORT_TAG}>\nAlready handled by parallel agents in this chat:\n`;
  const footer = `\n</${REPORT_TAG}>`;
  const available = budget - header.length - footer.length;
  const kept: string[] = [];
  let used = 0;
  for (let i = reports.length - 1; i >= 0; i--) {
    const entry = formatReport(reports[i]);
    if (used + entry.length > available) break;
    kept.unshift(entry);
    used += entry.length + 1;
  }
  // The newest result is worth keeping even when it has to be cut (`clip` adds three characters).
  if (kept.length === 0 && available > 3) kept.push(clip(formatReport(reports[reports.length - 1]), available - 3));
  return kept.length === 0 ? '' : `${header}${kept.join('\n')}${footer}`;
}

/** Most recent content wins: entries are taken from the end until the budget is spent. */
export function buildSideTranscript(events: HarnessEvent[], running: boolean, budget = SIDE_TRANSCRIPT_BUDGET): string {
  const resolved = resolvedSideContext(events, Math.min(RESOLVED_SIDE_BUDGET, Math.floor(budget / 2)));
  const chatBudget = budget - resolved.length;
  // historyFromLog drops a user message with no reply yet: the marker keeps the in-progress turn.
  const marker = running
    ? [{ ...events[events.length - 1], sessionSeq: undefined, event: { type: 'text_delta' as const, text: '\n[still working on this]' } }]
    : [];
  const entries = historyFromLog(events.length ? [...events, ...marker] : []).map((message) => {
    if (message.role === 'tool') return `Tool result: ${clip(message.content, MAX_TOOL_CHARS)}`;
    const calls = message.role === 'assistant'
      ? (message.toolCalls ?? []).map((call) => `\nTool call: ${call.name} ${clip(JSON.stringify(call.arguments ?? {}), MAX_TOOL_CHARS)}`).join('')
      : '';
    return `${message.role === 'user' ? 'User' : 'Assistant'}: ${clip(String(message.content), MAX_MESSAGE_CHARS)}${calls}`;
  });
  const kept: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0 && used < chatBudget; i--) {
    const entry = entries[i].length > chatBudget - used ? entries[i].slice(-(chatBudget - used)) : entries[i];
    kept.unshift(entry);
    used += entry.length + 2;
  }
  const chat = kept.join('\n\n').replaceAll('</chat-so-far>', '');
  return [chat, resolved.replaceAll('</chat-so-far>', '')].filter(Boolean).join('\n\n');
}

export function buildSidePrompt(transcript: string, text: string, isolated: boolean): string {
  return [
    'You are a side agent helping with an ongoing chat. The main agent is still working in parallel on the same project.',
    'Handle only the new user message below; do not continue or redo the main agent\'s task.',
    isolated
      ? 'You work in your own Git worktree, a copy of the project including its uncommitted changes. Make any file changes there.'
      : 'You share the working directory with the main agent: avoid editing files it may be editing.',
    'End with a short summary of what you found or changed.',
    ...(transcript ? ['', '<chat-so-far>', transcript, '</chat-so-far>'] : []),
    '',
    'New user message:',
    text,
  ].join('\n');
}

export interface SideReport {
  id: string;
  message: string;
  status: 'done' | 'failed' | 'cancelled';
  summary: string;
  branch?: string;
  /** Session seq of the finish event: a rewind to before it drops the report. */
  finishedSeq?: number;
  /** Session seq of the turn that carried it to the main agent; pending while unset. */
  deliveredSeq?: number;
  /** May start a turn on its own: only results that arrived while the session was loaded. */
  wakes?: boolean;
}

function formatReport(report: SideReport): string {
  return [
    `- Message: ${clip(report.message, 500)}`,
    `  Status: ${report.status}`,
    ...(report.summary ? [`  Summary: ${clip(report.summary, MAX_REPORT_SUMMARY_CHARS)}`] : []),
    ...(report.branch ? [`  Changed files are on branch: ${report.branch}`] : []),
  ].join('\n').replaceAll(`</${REPORT_TAG}>`, '');
}

/** Prepends what the side agents did to the text the main agent receives. */
export function withSideReports(text: string, reports: SideReport[]): string {
  const body = reports.map(formatReport).join('\n');
  return `<${REPORT_TAG}>\nWhile you were working, parallel agents handled these user messages:\n${body}\n</${REPORT_TAG}>\n\n${text}`;
}

/** Bounds both lists separately, so delivered reports never push out pending ones. */
export function capSideReports(reports: SideReport[]): SideReport[] {
  const keep = new Set([
    ...reports.filter((report) => report.deliveredSeq === undefined).slice(-MAX_SIDE_REPORTS),
    ...reports.filter((report) => report.deliveredSeq !== undefined).slice(-MAX_SIDE_REPORTS),
  ]);
  return reports.filter((report) => keep.has(report));
}

/**
 * Reports recorded in a log, with their delivery state. Only finish events carrying `reportSummary`
 * count, so logs written before delivery markers existed never replay stale reports.
 */
export function restoreSideReports(events: HarnessEvent[]): SideReport[] {
  const reports = new Map<string, SideReport>();
  for (const { event, sessionSeq } of liveEvents(events)) {
    if (event.type === 'side_finished' && event.side.reportSummary !== undefined) {
      const { side } = event;
      const branch = liveBranch(side);
      reports.set(side.id, {
        id: side.id,
        message: side.text,
        status: side.status as SideReport['status'],
        summary: side.reportSummary!,
        ...(branch ? { branch } : {}),
        finishedSeq: sessionSeq,
      });
    } else if (event.type === 'side_reports_delivered') {
      for (const id of event.ids) {
        const report = reports.get(id);
        if (report) report.deliveredSeq = sessionSeq ?? 0;
      }
    }
  }
  return capSideReports([...reports.values()]);
}

/** Removes the prefix added by `withSideReports` from a message read back from an engine transcript. */
export function stripSideReports(text: string): string {
  return text.replace(new RegExp(`^<${REPORT_TAG}>[\\s\\S]*?</${REPORT_TAG}>\\n\\n`), '');
}

export const INTERRUPTED_SIDE_ERROR = 'Interrupted by a daemon restart';

/** Side agents logged as started and never finished, i.e. cut off by a daemon restart. */
export function orphanedSides(events: HarnessEvent[], isRunning: (id: string) => boolean = () => false) {
  const open = new Map<string, Extract<HarnessEvent['event'], { type: 'side_started' }>['side']>();
  for (const { event } of events) {
    if (event.type === 'side_started') open.set(event.side.id, event.side);
    else if (event.type === 'side_finished') open.delete(event.side.id);
  }
  return [...open.values()]
    .filter((side) => !isRunning(side.id))
    .map((side) => ({ ...side, status: 'failed' as const, error: INTERRUPTED_SIDE_ERROR, endedAt: new Date().toISOString() }));
}

/** Side agents whose interruption is already in the log. */
export function loggedInterruptedSides(events: HarnessEvent[]) {
  return events.flatMap(({ event }) =>
    event.type === 'side_finished' && event.side.error === INTERRUPTED_SIDE_ERROR ? [event.side] : []);
}

const closures = new Map<string, Promise<unknown>>();

/** One writer of missing finish events per log: `task` must re-read the log before appending. */
export function withSideClosureLock(logKey: string, task: () => Promise<void>): Promise<void> {
  const run = (closures.get(logKey) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => undefined);
  closures.set(logKey, tail);
  void tail.then(() => {
    if (closures.get(logKey) === tail) closures.delete(logKey);
  });
  return run;
}
