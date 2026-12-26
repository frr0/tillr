import type { HarnessEvent } from '@tillr/shared';
import { historyFromLog } from '../native/historyFromLog.js';

export const SIDE_TRANSCRIPT_BUDGET = 24_000;
const MAX_MESSAGE_CHARS = 6000;
const MAX_TOOL_CHARS = 400;
const REPORT_TAG = 'tillr-side-agent-reports';

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}...`;
}

/** Most recent content wins: entries are taken from the end until the budget is spent. */
export function buildSideTranscript(events: HarnessEvent[], running: boolean, budget = SIDE_TRANSCRIPT_BUDGET): string {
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
  for (let i = entries.length - 1; i >= 0 && used < budget; i--) {
    const entry = entries[i].length > budget - used ? entries[i].slice(-(budget - used)) : entries[i];
    kept.unshift(entry);
    used += entry.length + 2;
  }
  return kept.join('\n\n');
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
}

/** Prepends what the side agents did to the text the main agent receives. */
export function withSideReports(text: string, reports: SideReport[]): string {
  const body = reports.map((report) => [
    `- Message: ${clip(report.message, 500)}`,
    `  Status: ${report.status}`,
    ...(report.summary ? [`  Summary: ${clip(report.summary, 1500)}`] : []),
    ...(report.branch ? [`  Changed files are on branch: ${report.branch}`] : []),
  ].join('\n')).join('\n').replaceAll(`</${REPORT_TAG}>`, '');
  return `<${REPORT_TAG}>\nWhile you were working, parallel agents handled these user messages:\n${body}\n</${REPORT_TAG}>\n\n${text}`;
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
