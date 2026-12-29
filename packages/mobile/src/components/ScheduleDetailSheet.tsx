import { useEffect, useState } from 'react';
import type { ScheduleJob, ScheduleRun } from '@tillr/shared';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  X,
  Zap,
} from 'lucide-react';
import { PRIMARY_BUTTON } from './browseShared';
import { CARD_RADIUS, CONTROL } from './shapes';
import { ActionsMenu } from './schedules/ActionsMenu';
import { Collapsible } from './schedules/fields';
import { FullPage } from './schedules/FullPage';
import {
  canTogglePauseSchedule,
  describeActionFailure,
  formatActionSummary,
  formatDurationMinutes,
  formatTimestamp,
  formatTriggerSummary,
  formatCandidateWeekly,
  formatWakeupReason,
  humanizeLastError,
  isHttpUrl,
  isIssueWorkerActionEnabled,
  orchOutcomeInfo,
  orchToneClass,
  scheduleStatusBadgeClass,
  scheduleStatusDotClass,
  scheduleStatusLabel,
  type ActionFeedback,
} from '../schedules/scheduleFormat';

export interface ScheduleDetailSheetProps {
  open: boolean;
  job: ScheduleJob | null;
  runs: ScheduleRun[];
  loadingRuns?: boolean;
  onClose: () => void;
  onLoadRuns: (id: string) => Promise<ScheduleRun[]>;
  onEdit: (job: ScheduleJob) => void;
  onPause: (id: string) => Promise<ScheduleJob>;
  onResume: (id: string) => Promise<ScheduleJob>;
  onRunNow: (id: string) => Promise<ScheduleRun>;
  onDelete: (id: string) => Promise<void>;
  onOpenSession: (sessionId: string, job: ScheduleJob) => void;
}

function OrchBadge({ outcome }: { outcome: string }) {
  const { label, tone } = orchOutcomeInfo(outcome);
  return (
    <span
      data-tone={tone}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${orchToneClass(tone)}`}
    >
      {label}
    </span>
  );
}

/** Same external-link mechanism as chat links, which works in the Capacitor WebView. */
function OrchLink({ url, label }: { url?: string; label: string }) {
  if (!isHttpUrl(url)) return <span className="font-medium">{label}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-amber-400 underline"
    >
      {label}
    </a>
  );
}

export function ScheduleDetailSheet({
  open,
  job,
  runs,
  loadingRuns = false,
  onClose,
  onLoadRuns,
  onEdit,
  onPause,
  onResume,
  onRunNow,
  onDelete,
  onOpenSession,
}: ScheduleDetailSheetProps) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open || !job) return;
    setFeedback(null);
    void onLoadRuns(job.id).catch((err) => {
      setFeedback(describeActionFailure(err, 'Failed to load run history.'));
    });
  }, [open, job?.id, onLoadRuns]);

  if (!open || !job) return null;

  const isPaused = job.status === 'paused';
  const canTogglePause = canTogglePauseSchedule(job.status);

  const runAction = async (fn: () => Promise<unknown>, fallbackErr: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback(describeActionFailure(err, fallbackErr));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FullPage
      label={job.name}
      onDismiss={onClose}
      header={
        <>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-[#f4f4f5] break-words">{job.name}</h2>
            <p className="text-xs text-zinc-400 truncate">{formatTriggerSummary(job.trigger)}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <ActionsMenu
              key={job.id}
              name={job.name}
              disabled={busy}
              paused={isPaused}
              onTogglePause={
                canTogglePause
                  ? () =>
                      void runAction(
                        () => (isPaused ? onResume(job.id) : onPause(job.id)),
                        isPaused ? 'Failed to resume schedule.' : 'Failed to pause schedule.',
                      )
                  : undefined
              }
              onEdit={() => onEdit(job)}
              onDelete={() =>
                void runAction(async () => {
                  await onDelete(job.id);
                  onClose();
                }, 'Failed to delete schedule.')
              }
            />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className={`inline-flex items-center justify-center ${CONTROL} text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100`}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </>
      }
    >
      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-sm ${
            feedback.kind === 'error'
              ? 'bg-red-500/10 border-red-500/20 text-red-300'
              : 'bg-amber-500/10 border-amber-500/20 text-amber-200'
          }`}
        >
          <span className="min-w-0 flex-1 break-words">{feedback.message}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setFeedback(null)}
            className="shrink-0 opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Status + meta */}
      <div className={`${CARD_RADIUS} bg-surface-card border border-white/[0.06] p-4 space-y-2.5 text-xs`}>
        <div className="flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${scheduleStatusBadgeClass(job.status)}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${scheduleStatusDotClass(job.status)}`} />
            {scheduleStatusLabel(job.status)}
          </span>
          <span className="text-zinc-500 tabular-nums">{job.runCount} runs</span>
        </div>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <div>
            <dt className="text-zinc-500">Next run</dt>
            <dd className="text-zinc-200">{formatTimestamp(job.nextRunAt)}</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Last run</dt>
            <dd className="text-zinc-200">{formatTimestamp(job.lastRunAt)}</dd>
          </div>
        </dl>

        <button
          type="button"
          disabled={busy}
          onClick={() => void runAction(() => onRunNow(job.id), 'Failed to trigger schedule.')}
          className={`${PRIMARY_BUTTON} w-full gap-1.5`}
        >
          <Zap className="w-3.5 h-3.5" />
          Run now
        </button>

        <div className="border-t border-white/[0.06] pt-2.5">
          <div className="space-y-1 text-zinc-300">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="font-medium text-zinc-100">{formatActionSummary(job.action)}</p>
              {isIssueWorkerActionEnabled(job.action) && (
                <span className="inline-flex items-center rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
                  Issue worker
                </span>
              )}
            </div>
            {job.action.kind === 'new_session' && job.action.prompt && (
              <p className="text-zinc-400 whitespace-pre-wrap break-words line-clamp-4">
                {job.action.prompt}
              </p>
            )}
            {job.action.kind === 'follow_up' && (
              <p className="text-zinc-400 whitespace-pre-wrap break-words line-clamp-4">
                {job.action.prompt}
              </p>
            )}
            {job.action.kind === 'orch' && (
              <p className="font-mono text-[11px] text-zinc-400 break-all">{job.action.cwd}</p>
            )}
            {job.action.kind === 'shell' && (
              <p className="font-mono text-[11px] text-zinc-400 break-all">
                {job.action.cwd} $ {job.action.command}
              </p>
            )}
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <div>
            <dt className="text-zinc-500">Missed-run policy</dt>
            <dd className="text-zinc-200">
              {job.missedPolicy === 'run_now' ? 'Run on startup' : 'Skip missed'}
            </dd>
          </div>
          {job.quotaStatus && !job.quotaStatus.decision && (
            <div>
              <dt className="text-zinc-500">Quota status</dt>
              <dd className="text-zinc-200">
                {typeof job.quotaStatus.remainingFiveHourPct === 'number'
                  ? `${Math.round(job.quotaStatus.remainingFiveHourPct)}% 5h`
                  : 'Checking'}
                {job.quotaStatus.resetsAt
                  ? ` · resets ${formatTimestamp(job.quotaStatus.resetsAt)}`
                  : ''}
              </dd>
            </div>
          )}
        </dl>

        {job.quotaStatus?.note && (
          <p className="text-[11px] text-amber-300/90 pt-1">{job.quotaStatus.note}</p>
        )}
        {job.lastError && (
          <div className="mt-1 rounded-md border border-red-500/20 bg-red-500/10 px-2.5 py-2 space-y-1">
            <p className="text-[11px] font-medium text-red-300">
              Last run failed{job.lastRunAt ? ` · ${formatTimestamp(job.lastRunAt)}` : ''}
            </p>
            <p className="text-[11px] text-red-200/90 break-words">
              {humanizeLastError(job.lastError)}
            </p>
            {(() => {
              const failedRun = runs.find((r) => r.sessionId && r.status === 'failed');
              return failedRun?.sessionId ? (
                <button
                  type="button"
                  onClick={() => onOpenSession(failedRun.sessionId!, job)}
                  className="inline-flex items-center gap-1 text-[11px] text-sky-300 hover:text-sky-200"
                >
                  <ExternalLink className="w-3 h-3" />
                  Open failed session
                </button>
              ) : null;
            })()}
          </div>
        )}
      </div>

      {/* Scheduler decision / Why waiting (quota_paced) */}
      {job.trigger.kind === 'quota_paced' && (() => {
        const qs = job.quotaStatus;
        const decision = qs?.decision;
        const reason = qs?.reason ?? decision?.reason;
        if (!decision && !reason) return null;
        const wakeupAt = job.nextRunAt ?? decision?.nextWakeupAt ?? qs?.nextCheckAt;
        const wakeupReason = formatWakeupReason(decision?.nextWakeupReason);
        return (
          <Collapsible
            key={job.id}
            label="Scheduler decision"
            title="Why waiting / Scheduler decision"
            defaultOpen
          >
            <div className="flex justify-end">
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  decision?.shouldRun
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : scheduleStatusBadgeClass(job.status)
                }`}
              >
                {decision
                  ? decision.shouldRun
                    ? 'Eligible to run'
                    : 'Waiting'
                  : scheduleStatusLabel(job.status)}
              </span>
            </div>

            {reason && (
              <p className="text-xs text-zinc-200 leading-snug break-words">{reason}</p>
            )}

            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-1.5 border-t border-white/[0.06] text-[11px]">
              {(decision?.activeWindowName || decision?.reserveFloorFiveHourPct !== undefined) && (
                <div>
                  <dt className="text-zinc-500">Active window</dt>
                  <dd className="text-zinc-200">
                    {decision?.activeWindowName ?? 'Default'}
                    {decision?.reserveFloorFiveHourPct !== undefined
                      ? ` · ${Math.round(decision.reserveFloorFiveHourPct)}% 5h floor`
                      : ''}
                  </dd>
                </div>
              )}
              {(wakeupAt || wakeupReason) && (
                <div>
                  <dt className="text-zinc-500">Next wake-up</dt>
                  <dd className="text-zinc-200">
                    {wakeupAt ? formatTimestamp(wakeupAt) : '—'}
                    {wakeupReason ? ` (${wakeupReason})` : ''}
                  </dd>
                </div>
              )}
              {decision?.selectedBucket && (
                <div>
                  <dt className="text-zinc-500">Selected bucket</dt>
                  <dd className="font-mono text-zinc-200">{decision.selectedBucket}</dd>
                </div>
              )}
              {typeof decision?.computedMaxDurationMs === 'number' && (
                <div>
                  <dt className="text-zinc-500">Computed cap</dt>
                  <dd className="text-zinc-200">
                    {formatDurationMinutes(decision.computedMaxDurationMs)}
                  </dd>
                </div>
              )}
            </dl>

            {decision && decision.candidates.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-white/[0.06]">
                <p className="text-[11px] font-medium text-zinc-400">Candidates</p>
                <div className="divide-y divide-white/[0.05]">
                  {decision.candidates.map((cand) => (
                    <div
                      key={cand.bucket}
                      className="py-2 space-y-1 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-mono font-medium text-zinc-100">{cand.bucket}</span>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {cand.expiringSurplus && (
                            <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                              expiring
                            </span>
                          )}
                          {(cand.eligible || !cand.reason) && (
                            <span
                              className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${
                                cand.eligible
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                  : 'bg-white/[0.05] text-zinc-400 border-white/[0.1]'
                              }`}
                            >
                              {cand.eligible ? 'Eligible' : 'Ineligible'}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-zinc-400 tabular-nums">
                        {typeof cand.fiveHourRemaining === 'number' && (
                          <span>5h {Math.round(cand.fiveHourRemaining)}%</span>
                        )}
                        {formatCandidateWeekly(cand) && (
                          <span className="break-words">{formatCandidateWeekly(cand)}</span>
                        )}
                      </div>
                      {cand.reason && (
                        <p className="text-zinc-500 break-words">{cand.reason}</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Collapsible>
        );
      })()}

      {/* Run History */}
      <Collapsible key={`runs-${job.id}`} title="Run history" defaultOpen>
        {loadingRuns && runs.length === 0 ? (
          <p className="text-xs text-zinc-500 py-3">Loading runs...</p>
        ) : runs.length === 0 ? (
          <p className="text-xs text-zinc-500 py-3">No runs recorded yet.</p>
        ) : (
          <div className="space-y-2">
            {runs.map((run) => {
              const hasOutput = Boolean(run.output && run.output.trim().length > 0);
              const expanded = Boolean(expandedOutputs[run.id]);
              // A skipped orch run exits non-zero when locked: not a failure.
              const benignExit =
                run.orchOutcome === 'deferred_locked' || run.orchOutcome === 'no_ready_issues';
              return (
                <div
                  key={run.id}
                  className={`${CARD_RADIUS} bg-surface-card border border-white/[0.06] p-3 space-y-2 text-xs`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${scheduleStatusBadgeClass(run.status)}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${scheduleStatusDotClass(run.status)}`} />
                      {scheduleStatusLabel(run.status)}
                    </span>
                    <span className="text-[11px] text-zinc-500">{run.triggerReason}</span>
                  </div>

                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-zinc-400">
                    <span>Triggered: {formatTimestamp(run.triggeredAt)}</span>
                    {run.completedAt && <span>Completed: {formatTimestamp(run.completedAt)}</span>}
                  </div>

                  {(run.selectedBucket ||
                    run.issueNumber !== undefined ||
                    typeof run.computedMaxDurationMs === 'number' ||
                    run.wrapUpSentAt ||
                    run.timedOut) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {run.selectedBucket && (
                        <span className="inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-mono text-sky-300">
                          {run.selectedBucket}
                        </span>
                      )}
                      {run.issueNumber !== undefined && (
                        <span className="inline-flex items-center rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-300 max-w-full truncate">
                          #{run.issueNumber}
                          {run.issueTitle ? ` ${run.issueTitle}` : ''}
                        </span>
                      )}
                      {typeof run.computedMaxDurationMs === 'number' && (
                        <span className="inline-flex items-center rounded-full border border-white/[0.12] bg-white/[0.05] px-2 py-0.5 text-[10px] tabular-nums text-zinc-300">
                          cap {formatDurationMinutes(run.computedMaxDurationMs)}
                        </span>
                      )}
                      {run.wrapUpSentAt && (
                        <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                          Wrap-up sent
                        </span>
                      )}
                      {run.timedOut && (
                        <span className="inline-flex items-center rounded-full border border-red-500/30 bg-red-500/15 px-2 py-0.5 text-[10px] font-medium text-red-300">
                          Timed out
                        </span>
                      )}
                    </div>
                  )}

                  {run.decisionSummary && (
                    <p className="text-[11px] text-zinc-400 break-words">{run.decisionSummary}</p>
                  )}

                  {run.orchOutcome && (
                    <div>
                      <OrchBadge outcome={run.orchOutcome} />
                    </div>
                  )}

                  {run.orchItems && run.orchItems.length > 0 && (
                    <ul aria-label="Orch issues" className="space-y-1">
                      {run.orchItems.map((item, idx) => (
                        <li
                          key={`${item.issueNumber}-${idx}`}
                          className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-zinc-300"
                        >
                          <OrchLink url={item.issueUrl} label={`#${item.issueNumber}`} />
                          {item.prNumber !== undefined && (
                            <>
                              <span className="text-zinc-600">→</span>
                              <OrchLink url={item.prUrl} label={`PR #${item.prNumber}`} />
                            </>
                          )}
                          <OrchBadge outcome={item.outcome} />
                          {item.reason && (
                            <span className="min-w-0 text-zinc-400 break-words">{item.reason}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {run.error && (
                    <p className="text-[11px] text-red-300 break-words">{run.error}</p>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {run.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(run.sessionId!, job)}
                        className={`inline-flex items-center gap-1.5 ${CONTROL} bg-white/[0.07] hover:bg-white/[0.12] px-3 text-xs font-medium text-zinc-100 transition-colors`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open Session
                      </button>
                    )}

                    {typeof run.exitCode === 'number' && (
                      <span
                        className={`inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-mono font-medium border ${
                          run.exitCode === 0
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            : benignExit
                              ? orchToneClass('neutral')
                              : 'bg-red-500/15 text-red-300 border-red-500/30'
                        }`}
                      >
                        exit {run.exitCode}
                      </span>
                    )}

                    {hasOutput && (
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedOutputs((prev) => ({ ...prev, [run.id]: !prev[run.id] }))
                        }
                        className={`inline-flex items-center gap-1 ${CONTROL} bg-white/[0.05] hover:bg-white/[0.09] px-2.5 text-[11px] font-medium text-zinc-300 transition-colors`}
                      >
                        {expanded ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        {expanded ? 'Hide output' : 'View output'}
                      </button>
                    )}
                  </div>

                  {hasOutput && expanded && (
                    <pre className="max-h-56 overflow-auto rounded-lg bg-[#070708] border border-white/[0.08] p-2.5 text-[11px] leading-relaxed font-mono text-zinc-200 whitespace-pre-wrap break-words">
                      {run.output}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Collapsible>
    </FullPage>
  );
}
