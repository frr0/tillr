import { useEffect, useState } from 'react';
import type { ScheduleJob, ScheduleRun } from '@tillr/shared';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Pause,
  Pencil,
  Play,
  Trash2,
  Zap,
} from 'lucide-react';
import { BottomSheet } from './BottomSheet';
import {
  formatActionSummary,
  formatDurationMinutes,
  formatTimestamp,
  formatTriggerSummary,
  formatCandidateWeekly,
  formatWakeupReason,
  isHttpUrl,
  isIssueWorkerActionEnabled,
  orchOutcomeInfo,
  orchToneClass,
  scheduleStatusBadgeClass,
  scheduleStatusDotClass,
  scheduleStatusLabel,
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
      className="inline-flex min-h-10 items-center font-medium text-amber-400 underline"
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
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open || !job) return;
    setError(null);
    setConfirmDelete(false);
    void onLoadRuns(job.id).catch((err) => {
      setError((err as Error).message || 'Failed to load run history.');
    });
  }, [open, job?.id, onLoadRuns]);

  if (!job) return null;

  const isPaused = job.status === 'paused';
  const canTogglePause =
    job.status === 'paused' ||
    job.status === 'scheduled' ||
    job.status === 'waiting_quota';

  const runAction = async (fn: () => Promise<unknown>, fallbackErr: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message || fallbackErr);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={job.name}
      subtitle={formatTriggerSummary(job.trigger)}
      bodyClassName="space-y-4"
    >
      {error && (
        <div
          role="alert"
          className="rounded-xl bg-red-500/15 border border-red-500/30 px-3 py-2 text-xs text-red-200"
        >
          {error}
        </div>
      )}

      {/* Status + meta */}
      <div className="rounded-2xl bg-[#111113] border border-white/[0.06] p-3.5 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${scheduleStatusBadgeClass(job.status)}`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${scheduleStatusDotClass(job.status)}`} />
            {scheduleStatusLabel(job.status)}
          </span>
          <span className="text-zinc-500 tabular-nums">{job.runCount} runs</span>
        </div>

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

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-2 border-t border-white/[0.06] text-[11px]">
          <div>
            <dt className="text-zinc-500">Next run</dt>
            <dd className="text-zinc-200">{formatTimestamp(job.nextRunAt)}</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Last run</dt>
            <dd className="text-zinc-200">{formatTimestamp(job.lastRunAt)}</dd>
          </div>
          <div>
            <dt className="text-zinc-500">Missed policy</dt>
            <dd className="text-zinc-200">
              {job.missedPolicy === 'run_now' ? 'Run on startup' : 'Skip missed'}
            </dd>
          </div>
          {job.quotaStatus && (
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
          <p className="text-[11px] text-red-300 pt-1 break-words">Last error: {job.lastError}</p>
        )}
      </div>

      {/* Scheduler decision / Why waiting (quota_paced) */}
      {job.trigger.kind === 'quota_paced' && (() => {
        const qs = job.quotaStatus;
        const decision = qs?.decision;
        const reason = qs?.reason ?? decision?.reason;
        const wakeupAt = job.nextRunAt ?? decision?.nextWakeupAt ?? qs?.nextCheckAt;
        const wakeupReason = formatWakeupReason(decision?.nextWakeupReason);
        return (
          <section
            aria-label="Scheduler decision"
            className="rounded-2xl bg-[#111113] border border-white/[0.06] p-3.5 space-y-2.5 text-xs"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Why waiting / Scheduler decision
              </h3>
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
                <div className="space-y-1.5">
                  {decision.candidates.map((cand) => (
                    <div
                      key={cand.bucket}
                      className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] px-2.5 py-2 space-y-1 text-[11px]"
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
          </section>
        );
      })()}

      {/* Actions */}
      {!confirmDelete ? (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void runAction(() => onRunNow(job.id), 'Failed to trigger schedule.')}
            className="min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl bg-accent/20 hover:bg-accent/30 border border-accent/40 px-3 text-xs font-semibold text-accent-soft disabled:opacity-50 transition-colors"
          >
            <Zap className="w-3.5 h-3.5" />
            Run now
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => onEdit(job)}
            className="min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] px-3 text-xs font-medium text-zinc-100 disabled:opacity-50 transition-colors"
          >
            <Pencil className="w-3.5 h-3.5" />
            Edit
          </button>

          {canTogglePause && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => (isPaused ? onResume(job.id) : onPause(job.id)),
                  isPaused ? 'Failed to resume schedule.' : 'Failed to pause schedule.',
                )
              }
              className="min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] px-3 text-xs font-medium text-zinc-100 disabled:opacity-50 transition-colors"
            >
              {isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {isPaused ? 'Resume' : 'Pause'}
            </button>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
            className={`min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl bg-red-500/12 hover:bg-red-500/20 border border-red-500/25 px-3 text-xs font-medium text-red-300 disabled:opacity-50 transition-colors ${
              canTogglePause ? '' : 'col-span-2'
            }`}
          >
            <Trash2 className="w-3.5 h-3.5" />
            Delete
          </button>
        </div>
      ) : (
        <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 space-y-2.5">
          <p className="text-xs text-red-200">Delete schedule &ldquo;{job.name}&rdquo;?</p>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="min-h-10 rounded-lg bg-white/[0.08] px-3 text-xs font-medium text-zinc-200"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  await onDelete(job.id);
                  onClose();
                }, 'Failed to delete schedule.')
              }
              className="min-h-10 rounded-lg bg-red-500 hover:bg-red-400 px-3 text-xs font-semibold text-white disabled:opacity-50"
            >
              Confirm delete
            </button>
          </div>
        </div>
      )}

      {/* Run History */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          Run History
        </h3>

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
                  className="rounded-xl bg-[#111113] border border-white/[0.06] p-3 space-y-2 text-xs"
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
                        className="min-h-10 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] px-3 text-xs font-medium text-zinc-100 transition-colors"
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
                        className="min-h-10 inline-flex items-center gap-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.09] px-2.5 text-[11px] font-medium text-zinc-300 transition-colors"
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
      </section>
    </BottomSheet>
  );
}
