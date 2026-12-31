import {
  DAY_NIGHT_WINDOWS,
  folderBasename,
  formatDurationMs,
  formatTimestamp,
  parseDateTimeLocalToIso,
} from '../../schedules/scheduleFormat';
import type { PacedWindowDraft } from './formModel';
import type { ScheduleForm } from './useScheduleForm';

const PERMISSION_LABELS: Record<string, string> = {
  auto: 'Auto',
  bypassPermissions: 'Bypass',
  plan: 'Plan',
};

function join(parts: Array<string | false | undefined>): string {
  return parts.filter(Boolean).join(' · ');
}

function windowsLabel(windows: PacedWindowDraft[]): string | undefined {
  if (windows.length === 0) return undefined;
  const isDayNight =
    windows.length === DAY_NIGHT_WINDOWS.length &&
    windows.every((w, i) => w.name === DAY_NIGHT_WINDOWS[i].name);
  if (isDayNight) return 'Day/Night';
  if (windows.length === 1) return windows[0].name.trim() || '1 window';
  return `${windows.length} windows`;
}

export function triggerLine({ trigger: t, isOrch }: ScheduleForm): string {
  switch (t.triggerTab) {
    case 'quota_ready':
      return join(['Quota reset', t.bucket, t.minFiveHourPct.trim() && `≥${t.minFiveHourPct.trim()}%`]);
    case 'at': {
      const iso = parseDateTimeLocalToIso(t.runAtLocal);
      return join(['One-shot', iso ? formatTimestamp(iso) : 'no date']);
    }
    case 'recurring': {
      const mins = Number(t.intervalMinutes);
      const detail =
        t.recurringMode === 'cron'
          ? `Cron ${t.cronExpression}`.trim()
          : mins >= 1 && `Every ${formatDurationMs(mins * 60_000)}`;
      return join(['Recurring', detail]);
    }
    case 'quota_paced': {
      const count = t.pacedBuckets.filter((b) => b.enabled).length;
      return join([
        'Quota paced',
        !isOrch && `${count} bucket${count === 1 ? '' : 's'}`,
        windowsLabel(t.pacedWindows),
      ]);
    }
  }
}

export function actionLine({ action: a, isQuotaPaced, isSession, isOrch }: ScheduleForm): string {
  const folder = a.cwd.trim() ? folderBasename(a.cwd.trim()) : 'no folder';
  if (isOrch) return join(['Orch', folder, `max ${a.maxIssues}`]);
  if (isSession) {
    return join(['New session', folder, isQuotaPaced && a.issueWorkerEnabled && 'issue worker']);
  }
  if (a.actionTab === 'follow_up') {
    return join(['Follow-up', a.followUpSessionId.trim().slice(0, 12) || 'no session']);
  }
  return join(['Shell', a.shellCommand.trim() || 'no command']);
}

export function optionsLine({ action: a, isSession, missedPolicy }: ScheduleForm): string {
  const missed = missedPolicy === 'run_now' ? 'run on startup' : 'skip missed';
  const askFirst =
    a.requireApprovalForExternalGithub &&
    (isSession || a.actionTab === 'follow_up') &&
    "Others' GitHub items: ask first";
  if (!isSession) {
    return join([missed === 'skip missed' ? 'Skip missed' : 'Run on startup', askFirst]);
  }
  return join([
    PERMISSION_LABELS[a.permissionMode] ?? a.permissionMode,
    a.worktree && 'worktree',
    missed,
    askFirst,
  ]);
}
