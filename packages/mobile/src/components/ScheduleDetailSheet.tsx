import { useEffect, useState } from 'react';
import type {
  DecideExternalApprovalRequest,
  HeldIssue,
  ReleaseHeldIssueResponse,
  ScheduleJob,
  ScheduleRun,
} from '@tillr/shared';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  X,
  Zap,
} from 'lucide-react';
import { QuotaText } from './QuotaText';
import { CARD_RADIUS, CONTROL } from './shapes';
import { SECONDARY_BUTTON, SOLID_BUTTON } from './browseShared';
import { ActionsMenu } from './schedules/ActionsMenu';
import { ExternalApprovalSection } from './schedules/ExternalApprovalSection';
import { Collapsible } from './schedules/fields';
import { FeedbackBanner } from './schedules/FeedbackBanner';
import { FullPage } from './schedules/FullPage';
import { HeldIssuesSection } from './schedules/HeldIssuesSection';
import {
  canTogglePauseSchedule,
  describeActionFailure,
  formatActionSummary,
  formatDurationMinutes,
  formatTimestamp,
  formatTriggerSummary,
  formatCandidateWeekly,
  formatWakeupReason,
  describeRunUsage,
  formatNextCheck,
  formatRunRange,
  splitDecisionReason,
  humanizeLastError,
  isHttpUrl,
  isIssueWorkerActionEnabled,
  orchOutcomeInfo,
  orchToneDotClass,
  scheduleStatusDotClass,
  scheduleStatusLabel,
  type ActionFeedback,
} from '../schedules/scheduleFormat';

export interface ScheduleDetailSheetProps {
  open: boolean;
  job: ScheduleJob | null;
  runs: ScheduleRun[];
  loadingRuns?: boolean;
  heldIssues?: HeldIssue[];
  heldError?: string | null;
  onClose: () => void;
  onLoadRuns: (id: string) => Promise<ScheduleRun[]>;
  onReleaseHeldIssue?: (
    jobId: string,
    issueNumber: number,
    confirmUnpublished?: boolean,
  ) => Promise<ReleaseHeldIssueResponse>;
  onDecideExternalApproval?: (
    id: string,
    body: DecideExternalApprovalRequest,
  ) => Promise<ScheduleJob>;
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
      className={`inline-flex items-center text-[11px] text-body dot ${orchToneDotClass(tone)}`}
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
      className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-accent underline"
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
  heldIssues = [],
  heldError = null,
  onClose,
  onLoadRuns,
  onReleaseHeldIssue,
  onDecideExternalApproval,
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
            <h2 className="text-lg font-semibold text-primary break-words">{job.name}</h2>
            <p className="text-xs text-muted truncate">{formatTriggerSummary(job.trigger)}</p>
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
              className={`inline-flex items-center justify-center ${CONTROL} text-muted hover:bg-elevated hover:text-primary`}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </>
      }
    >
      {feedback && <FeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)} />}

      {job.pendingExternalApproval && (
        <ExternalApprovalSection
          key={`${job.id}-${job.pendingExternalApproval.key}`}
          jobId={job.id}
          pending={job.pendingExternalApproval}
          onDecide={onDecideExternalApproval}
          onFeedback={setFeedback}
        />
      )}

      {/* Status + meta */}
      <div className={`${CARD_RADIUS} bg-surface border border-default p-4 space-y-2.5 text-xs`}>
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-medium text-primary">
            <span className={`w-1.5 h-1.5 rounded-full ${scheduleStatusDotClass(job.status)}`} />
            {scheduleStatusLabel(job.status)}
          </span>
          <span className="text-dim tabular-nums">{job.runCount} runs</span>
        </div>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <div>
            <dt className="text-dim">Next run</dt>
            <dd className="text-body">{formatTimestamp(job.nextRunAt)}</dd>
          </div>
          <div>
            <dt className="text-dim">Last run</dt>
            <dd className="text-body">{formatTimestamp(job.lastRunAt)}</dd>
          </div>
        </dl>

        <button
          type="button"
          disabled={busy}
          onClick={() => void runAction(() => onRunNow(job.id), 'Failed to trigger schedule.')}
          // Only one primary action per view: Approve takes it while an approval is pending.
          className={`${job.pendingExternalApproval ? SECONDARY_BUTTON : SOLID_BUTTON} w-full gap-1.5`}
        >
          <Zap className="w-3.5 h-3.5" />
          Run now
        </button>

        <div className="border-t border-default pt-2.5">
          <div className="space-y-1 text-body">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="font-medium text-primary">{formatActionSummary(job.action)}</p>
              {isIssueWorkerActionEnabled(job.action) && (
                <span className="inline-flex items-center rounded-full bg-elevated px-2 py-0.5 text-[10px] font-medium text-muted">
                  Issue worker
                </span>
              )}
            </div>
            {job.action.kind === 'new_session' && job.action.prompt && (
              <p className="text-muted whitespace-pre-wrap break-words line-clamp-4">
                {job.action.prompt}
              </p>
            )}
            {job.action.kind === 'follow_up' && (
              <p className="text-muted whitespace-pre-wrap break-words line-clamp-4">
                {job.action.prompt}
              </p>
            )}
            {job.action.kind === 'orch' && (
              <p className="font-mono text-[11px] text-muted break-all">{job.action.cwd}</p>
            )}
            {job.action.kind === 'shell' && (
              <p className="font-mono text-[11px] text-muted break-all">
                {job.action.cwd} $ {job.action.command}
              </p>
            )}
            {(job.action.kind === 'new_session' || job.action.kind === 'follow_up') &&
              job.action.requireApprovalForExternalGithub && (
                <p className="text-[11px] text-muted">Others' GitHub items: ask first</p>
              )}
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
          <div>
            <dt className="text-dim">Missed-run policy</dt>
            <dd className="text-body">
              {job.missedPolicy === 'run_now' ? 'Run on startup' : 'Skip missed'}
            </dd>
          </div>
          {job.quotaStatus && !job.quotaStatus.decision && (
            <div>
              <dt className="text-dim">Quota status</dt>
              <dd className="text-body">
                <QuotaText
                  text={
                    typeof job.quotaStatus.remainingFiveHourPct === 'number'
                      ? `${Math.round(job.quotaStatus.remainingFiveHourPct)}% 5h`
                      : 'Checking'
                  }
                />
                {job.quotaStatus.resetsAt
                  ? ` · resets ${formatTimestamp(job.quotaStatus.resetsAt)}`
                  : ''}
              </dd>
            </div>
          )}
        </dl>

        {job.quotaStatus?.note && (
          <p className="text-[11px] text-body pt-1 dot before:bg-warning">{job.quotaStatus.note}</p>
        )}
        {job.lastError && (
          <div
            className="mt-1 rounded-box border border-default px-2.5 py-2 space-y-1"
          >
            <p
              className={`text-[11px] font-medium text-primary dot ${job.status === 'failed' ? 'before:bg-danger' : 'before:bg-warning'}`}
            >
              Last run failed{job.lastRunAt ? ` · ${formatTimestamp(job.lastRunAt)}` : ''}
            </p>
            <p className="text-[11px] text-muted break-words">
              {humanizeLastError(job.lastError)}
            </p>
            {(() => {
              const failedRun = runs.find((r) => r.sessionId && r.status === 'failed');
              return failedRun?.sessionId ? (
                <button
                  type="button"
                  onClick={() => onOpenSession(failedRun.sessionId!, job)}
                  className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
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
        const split = reason ? splitDecisionReason(reason) : undefined;
        const detail = [
          split?.detail,
          wakeupAt ? formatNextCheck(wakeupAt) : undefined,
          wakeupReason || undefined,
        ]
          .filter(Boolean)
          .join(' · ');
        const plan = [
          decision?.activeWindowName || decision?.reserveFloorFiveHourPct !== undefined
            ? `${decision.activeWindowName ?? 'Default'}${
                decision.reserveFloorFiveHourPct !== undefined
                  ? ` · ${Math.round(decision.reserveFloorFiveHourPct)}% 5h floor`
                  : ''
              }`
            : undefined,
          decision?.selectedBucket ? `selected ${decision.selectedBucket}` : undefined,
          typeof decision?.computedMaxDurationMs === 'number'
            ? `cap ${formatDurationMinutes(decision.computedMaxDurationMs)}`
            : undefined,
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <Collapsible key={job.id} label="Scheduler decision" title="Why waiting" defaultOpen>
            <div className="space-y-0.5 text-xs">
              {decision?.shouldRun && (
                <p className="text-body dot before:bg-success">Eligible to run</p>
              )}
              {split && <p className="text-primary break-words">{split.title}</p>}
              {detail && <p className="text-[11px] text-dim break-words">{detail}</p>}
              {plan && <p className="text-[11px] text-dim break-words">{plan}</p>}
            </div>

            {decision && decision.candidates.length > 0 && (
              <ul aria-label="Candidates" className="border-t border-default pt-1.5">
                {decision.candidates.map((cand) => (
                  <li key={cand.bucket} className="py-1 text-[11px]">
                    <div className="flex items-baseline justify-between gap-2 flex-wrap">
                      <span className="text-xs text-body">{cand.bucket}</span>
                      <span className="text-dim tabular-nums text-right">
                        <QuotaText
                          text={[
                          typeof cand.fiveHourRemaining === 'number'
                            ? `5h ${Math.round(cand.fiveHourRemaining)}%`
                            : undefined,
                          formatCandidateWeekly(cand) || undefined,
                          cand.expiringSurplus ? 'expiring' : undefined,
                          cand.eligible ? 'eligible' : cand.reason ? undefined : 'ineligible',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        />
                      </span>
                    </div>
                    {cand.reason && <p className="text-dim break-words">{cand.reason}</p>}
                  </li>
                ))}
              </ul>
            )}
          </Collapsible>
        );
      })()}

      {/* Held issues (issue-worker jobs only) */}
      {isIssueWorkerActionEnabled(job.action) && (heldIssues.length > 0 || Boolean(heldError)) && (
        <HeldIssuesSection
          key={`held-${job.id}`}
          job={job}
          heldIssues={heldIssues}
          heldError={heldError}
          onOpenSession={onOpenSession}
          onReleaseHeldIssue={onReleaseHeldIssue}
          onFeedback={setFeedback}
        />
      )}

      {/* Run History */}
      <Collapsible key={`runs-${job.id}`} title="Run history" defaultOpen>
        {loadingRuns && runs.length === 0 ? (
          <p className="text-xs text-dim py-3">Loading runs...</p>
        ) : runs.length === 0 ? (
          <p className="text-xs text-dim py-3">No runs recorded yet.</p>
        ) : (
          <div className="space-y-2">
            {runs.map((run) => {
              const hasOutput = Boolean(run.output && run.output.trim().length > 0);
              const expanded = Boolean(expandedOutputs[run.id]);
              // A skipped orch run exits non-zero when locked: not a failure.
              const benignExit =
                run.orchOutcome === 'deferred_locked' || run.orchOutcome === 'no_ready_issues';
              const { usage, summary } = describeRunUsage(
                run,
                job.action.kind === 'new_session' ? job.action.agent : undefined,
              );
              return (
                <div
                  key={run.id}
                  className={`${CARD_RADIUS} bg-surface border border-default p-3 space-y-2 text-xs`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1.5 text-primary">
                        <span className={`w-1.5 h-1.5 rounded-full ${scheduleStatusDotClass(run.status)}`} />
                        {scheduleStatusLabel(run.status)}
                      </span>
                      <span className="text-[11px] text-dim tabular-nums">
                        {formatRunRange(run.triggeredAt, run.completedAt)}
                      </span>
                    </div>
                    {run.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(run.sessionId!, job)}
                        className={`inline-flex items-center gap-1.5 ${CONTROL} border border-default hover:bg-elevated px-3 text-xs font-medium text-body transition-colors`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open session
                      </button>
                    )}
                  </div>

                  <div className="space-y-0.5">
                    {run.issueNumber !== undefined && (
                      <p className="text-body break-words">
                        #{run.issueNumber}
                        {run.issueTitle ? ` ${run.issueTitle}` : ''}
                      </p>
                    )}
                    {usage && (
                      <p className="text-[11px] text-dim tabular-nums">
                        <QuotaText text={usage} />
                      </p>
                    )}
                    {summary && (
                      <p className="text-[11px] text-dim break-words">
                        <QuotaText text={summary} />
                      </p>
                    )}
                    {run.triggerReason && run.triggerReason !== 'quota_paced' && (
                      <p className="text-[11px] text-dim">Reason: {run.triggerReason}</p>
                    )}
                  </div>

                  {(run.wrapUpSentAt || run.timedOut) && (
                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-body">
                      {run.wrapUpSentAt && <span className="dot before:bg-warning">Wrap-up sent</span>}
                      {run.timedOut && <span className="dot before:bg-danger">Timed out</span>}
                    </div>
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
                          className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-body"
                        >
                          <OrchLink url={item.issueUrl} label={`#${item.issueNumber}`} />
                          {item.prNumber !== undefined && (
                            <>
                              <span className="text-dim">→</span>
                              <OrchLink url={item.prUrl} label={`PR #${item.prNumber}`} />
                            </>
                          )}
                          <OrchBadge outcome={item.outcome} />
                          {item.reason && (
                            <span className="min-w-0 text-muted break-words">{item.reason}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {run.error && (
                    <p className="text-[11px] text-muted break-words">{humanizeLastError(run.error)}</p>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {typeof run.exitCode === 'number' && (
                      <span
                        className={`text-[11px] text-dim font-mono dot ${
                          run.exitCode === 0
                            ? 'before:bg-success'
                            : benignExit
                              ? orchToneDotClass('neutral')
                              : 'before:bg-danger'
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
                        className={`inline-flex items-center gap-1 ${CONTROL} bg-elevated hover:bg-accent-soft px-2.5 text-[11px] font-medium text-body transition-colors`}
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
                    <pre className="max-h-56 overflow-auto rounded-box bg-code border border-default p-2.5 text-[11px] leading-relaxed font-mono text-body whitespace-pre-wrap break-words">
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
