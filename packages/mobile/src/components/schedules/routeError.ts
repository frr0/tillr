import type { ScheduleTrigger } from '@tillr/shared';
import type { PacedWindowDraft, TriggerTab, WorkChoice } from './formModel';

export interface RouteContext {
  work: WorkChoice;
  triggerTab: TriggerTab;
  recurringMode: 'interval' | 'cron';
  windows: PacedWindowDraft[];
  /** The trigger that was sent, to resolve the indexes in daemon messages. */
  sent?: ScheduleTrigger;
}

// First match wins.
const ROUTES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['name', ['name ', 'Schedule name']],
  [
    'cwd',
    ['action.cwd', 'cwd ', 'Working directory', 'Directory does not exist', 'Not a directory', 'Folder "', 'Repository is required'],
  ],
  ['iwRepo', ['action.issueWorker.repo']],
  [
    'sources',
    ['action.issueWorker must enable', 'action.issueWorker.issues', 'action.issueWorker.pullRequests', 'Issue worker'],
  ],
  [
    'filters',
    [
      'action.issueWorker.includeLabels',
      'action.issueWorker.excludeLabels',
      'action.issueWorker.excludeKeywords',
      'action.issueWorker.excludeNumbers',
    ],
  ],
  ['prompt', ['action.prompt', 'Prompt is required']],
  ['sessionId', ['action.sessionId', 'Session ID']],
  ['command', ['action.command', 'Shell command']],
  ['timeout', ['action.timeoutMs', 'Timeout']],
  ['maxIssues', ['action.maxIssues', 'Max issues']],
  ['runAt', ['trigger.runAt', 'Enter a valid date/time']],
  ['interval', ['trigger.everyMs', 'Interval ']],
  ['cron', ['trigger.expression', 'Cron expression']],
  ['timezone', ['trigger.timezone']],
  ['bucket', ['trigger.bucket ', 'Quota bucket']],
  ['minPct', ['trigger.minFiveHourPct', 'Minimum 5h quota']],
  ['minDuration', ['trigger.minDurationMs', 'Min duration']],
  ['maxDuration', ['trigger.maxDurationMs', 'Max duration']],
  ['grace', ['trigger.gracePeriodMs', 'Grace period']],
  ['maxConcurrent', ['trigger.maxConcurrentGlobal', 'Max concurrent global']],
  ['buckets', ['trigger.buckets', 'Enable at least one quota bucket']],
  ['missedPolicy', ['missedPolicy']],
];

const WINDOW_PARTS: Record<string, string> = {
  startTime: 'start',
  endTime: 'end',
  minFiveHourPct: 'pct',
};

/** Whether the form currently has a place to show an error of `field`. */
function isShown(field: string, { work, triggerTab, recurringMode }: RouteContext): boolean {
  const paced = triggerTab === 'quota_paced';
  switch (field) {
    case 'cwd':
      return work !== 'follow_up';
    case 'iwRepo':
    case 'sources':
    case 'filters':
      return work === 'issues';
    case 'prompt':
      return work === 'issues' || work === 'prompt' || work === 'follow_up';
    case 'sessionId':
      return work === 'follow_up';
    case 'command':
    case 'timeout':
      return work === 'shell';
    case 'maxIssues':
      return work === 'orch';
    case 'runAt':
      return triggerTab === 'at';
    case 'interval':
      return triggerTab === 'recurring' && recurringMode === 'interval';
    case 'cron':
      return triggerTab === 'recurring' && recurringMode === 'cron';
    case 'timezone':
      return paced || (triggerTab === 'recurring' && recurringMode === 'cron');
    case 'bucket':
    case 'minPct':
      return triggerTab === 'quota_ready';
    case 'minDuration':
    case 'maxDuration':
    case 'grace':
    case 'maxConcurrent':
      return paced;
    case 'buckets':
      return paced && work !== 'orch';
    default:
      return true;
  }
}

/** Field a daemon rejection belongs to, or undefined for a general error. */
export function routeError(message: string, context: RouteContext): string | undefined {
  const window = /^trigger\.windows\[(\d+)\]\.(\w+)/.exec(message);
  if (window) {
    const draft = context.windows[Number(window[1])];
    const part = WINDOW_PARTS[window[2]];
    return context.triggerTab === 'quota_paced' && draft && part
      ? `window:${draft.id}:${part}`
      : undefined;
  }
  const bucket = /^trigger\.buckets\[(\d+)\]\.(priority|model)/.exec(message);
  if (bucket && context.sent?.kind === 'quota_paced') {
    const id = context.sent.buckets[Number(bucket[1])]?.bucket;
    if (id) return `${bucket[2] === 'model' ? 'model' : 'prio'}:${id}`;
  }
  const field = ROUTES.find(([, prefixes]) => prefixes.some((p) => message.startsWith(p)))?.[0];
  return field && isShown(field, context) ? field : undefined;
}
