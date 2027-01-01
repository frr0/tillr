import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type {
  DecideExternalApprovalRequest,
  HeldIssue,
  ProjectInfo,
  ReleaseHeldIssueResponse,
  ScheduleJob,
  ScheduleRun,
  ScheduleSkippedIssue,
} from '@tillr/shared';
import { ArrowLeft, ChevronDown, ChevronRight, ExternalLink, Pause, Play, Zap } from 'lucide-react';
import { QuotaText } from './QuotaText';
import { CARD_RADIUS, CONTROL, tabClass } from './shapes';
import { SECONDARY_BUTTON, SOLID_BUTTON } from './browseShared';
import { ActionsMenu } from './schedules/ActionsMenu';
import { ExternalApprovalSection } from './schedules/ExternalApprovalSection';
import { Collapsible } from './schedules/fields';
import { FeedbackBanner } from './schedules/FeedbackBanner';
import { FormBackButton, FormPages } from './schedules/FormPages';
import { FullPage } from './schedules/FullPage';
import { HeldIssuesSection } from './schedules/HeldIssuesSection';
import { useDismissLayer } from './schedules/layers';
import { useScheduleForm, type ScheduleFormOptions } from './schedules/useScheduleForm';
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

export interface ScheduleDetailPageProps {
  job: ScheduleJob;
  runs: ScheduleRun[];
  loadingRuns?: boolean;
  heldIssues?: HeldIssue[];
  heldError?: string | null;
  projects: ProjectInfo[];
  generalDir?: string;
  activeSessionId?: string | null;
  activeSessionTitle?: string;
  onListModels?: ScheduleFormOptions['onListModels'];
  onUpdate: ScheduleFormOptions['onUpdate'];
  /** Another schedule was asked for: switch at once, or after discarding unsaved edits. */
  switchRequested?: boolean;
  onSwitch?: () => void;
  onCancelSwitch?: () => void;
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
  onPause: (id: string) => Promise<ScheduleJob>;
  onResume: (id: string) => Promise<ScheduleJob>;
  onRunNow: (id: string) => Promise<ScheduleRun>;
  onDelete: (id: string) => Promise<void>;
  onOpenSession: (sessionId: string, job: ScheduleJob) => void;
}

const TABS = [
  { id: 'status', label: 'Status' },
  { id: 'settings', label: 'Settings' },
  { id: 'history', label: 'History' },
] as const;

type DetailTab = (typeof TABS)[number]['id'];

const ICON_BUTTON = `inline-flex shrink-0 items-center justify-center ${CONTROL} text-muted hover:bg-elevated hover:text-primary disabled:opacity-50`;

const createUnavailable = () => Promise.reject(new Error('This page only edits schedules.'));

/** Same texts as the desktop app, with a generic one for reasons added later. */
function skipReasonText(item: ScheduleSkippedIssue): string {
  switch (item.reason) {
    case 'excluded':
      return 'Excluded by number';
    case 'in_flight':
      return 'Already taken by another chat';
    case 'open_pr':
      return typeof item.prNumber === 'number'
        ? `PR #${item.prNumber} already closes it`
        : 'An open PR already closes it';
    case 'labels':
      return "Labels don't match";
    case 'keywords':
      return 'Contains an excluded keyword';
    case 'assignee':
      return "Assignee doesn't match";
    case 'milestone':
      return "Milestone doesn't match";
    case 'rejected':
      return 'Rejected by you';
    case 'draft':
      return 'Still a draft';
    case 'handled':
      return 'Already handled';
    default:
      return 'Skipped by the daemon';
  }
}

function SkippedItems({ items }: { items: ScheduleSkippedIssue[] }) {
  return (
    <section aria-label="Skipped items" className="border-t border-default pt-2 space-y-1.5">
      <h3 className="text-xs font-medium text-primary">Skipped</h3>
      <ul className="space-y-1.5">
        {items.map((item) => (
          <li key={`${item.itemKind ?? 'issue'}-${item.number}`} className="min-w-0">
            <p className="text-xs text-body break-words">
              {item.itemKind === 'pr' ? 'PR ' : ''}#{item.number}
              {item.title.trim() ? ` · ${item.title.trim()}` : ''}
            </p>
            <p className="text-[11px] text-muted break-words">{skipReasonText(item)}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DiscardDialog({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
  useDismissLayer(true, onKeep);
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-5">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="Discard changes?"
        className={`w-full max-w-sm ${CARD_RADIUS} border border-strong bg-surface p-4 space-y-3 shadow-2xl`}
      >
        <h2 className="text-base font-semibold text-primary">Discard changes?</h2>
        <p className="text-xs text-muted">Your edits to this schedule are not saved.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" autoFocus onClick={onKeep} className={SECONDARY_BUTTON}>
            Keep editing
          </button>
          <button type="button" onClick={onDiscard} className={`${SECONDARY_BUTTON} text-danger`}>
            Discard
          </button>
        </div>
      </div>
    </div>
  );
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

/** Full-screen page of one schedule. Mount it with `key={job.id}`. */
export function ScheduleDetailPage({
  job,
  runs,
  loadingRuns = false,
  heldIssues = [],
  heldError = null,
  projects,
  generalDir,
  activeSessionId,
  activeSessionTitle,
  onListModels,
  onUpdate,
  switchRequested = false,
  onSwitch,
  onCancelSwitch,
  onClose,
  onLoadRuns,
  onReleaseHeldIssue,
  onDecideExternalApproval,
  onPause,
  onResume,
  onRunNow,
  onDelete,
  onOpenSession,
}: ScheduleDetailPageProps) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [expandedOutputs, setExpandedOutputs] = useState<Record<string, boolean>>({});

  const [tab, setTab] = useState<DetailTab>('status');
  const idPrefix = useId();
  const tabId = (id: DetailTab) => `${idPrefix}tab-${id}`;
  const panelId = (id: DetailTab) => `${idPrefix}panel-${id}`;
  const [leaving, setLeaving] = useState<(() => void) | null>(null);

  // The form edits a snapshot of the job, so that live updates never overwrite unsaved edits.
  const configKey = JSON.stringify([job.name, job.trigger, job.action, job.missedPolicy]);
  const syncedKeyRef = useRef(configKey);
  // Read when a save resolves, which may be several renders after it was sent.
  const latestRef = useRef({ job, configKey });
  latestRef.current = { job, configKey };
  const [formJob, setFormJob] = useState(job);
  const form = useScheduleForm({
    open: true,
    editingJob: formJob,
    projects,
    generalDir,
    onListModels: tab === 'settings' ? onListModels : undefined,
    onClose: () => {},
    onCreate: createUnavailable,
    onUpdate,
    onSaved: (saved) => {
      const latest = latestRef.current;
      // The job prop seen so far predates this save: only a later change may reload the form.
      syncedKeyRef.current = latest.configKey;
      // Nothing was sent when the form hands its own job back: reload the current one.
      setFormJob({ ...(saved === formJob ? latest.job : saved) });
      setFeedback({ kind: 'info', message: 'Schedule saved.' });
    },
  });
  const { dirty, page } = form;

  useEffect(() => {
    if (dirty || syncedKeyRef.current === configKey) return;
    syncedKeyRef.current = configKey;
    setFormJob(job);
  }, [configKey, dirty]);

  const resetForm = () => {
    syncedKeyRef.current = configKey;
    setFormJob({ ...job });
  };

  // Declared before any nested layer: back closes dialogs, then the sub-page, then this page.
  useDismissLayer(tab === 'settings' && page !== 'root', () => form.setPage('root'));

  useEffect(() => {
    if (switchRequested && !dirty) onSwitch?.();
  }, [switchRequested, dirty, onSwitch]);

  const requestLeave = (go: () => void) => {
    if (dirty) setLeaving(() => go);
    else go();
  };

  useEffect(() => {
    setFeedback(null);
    void onLoadRuns(job.id).catch((err) => {
      setFeedback(describeActionFailure(err, 'Failed to load run history.'));
    });
  }, [job.id, onLoadRuns]);

  const openSession = (sessionId: string) => requestLeave(() => onOpenSession(sessionId, job));

  const onTabKey = (e: KeyboardEvent, index: number) => {
    const target = {
      ArrowRight: (index + 1) % TABS.length,
      ArrowLeft: (index - 1 + TABS.length) % TABS.length,
      Home: 0,
      End: TABS.length - 1,
    }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    const next = TABS[target].id;
    setTab(next);
    document.getElementById(tabId(next))?.focus();
  };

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

  const skipped = job.quotaStatus?.skippedIssues ?? [];

  return (
    <>
    <FullPage
      label={job.name}
      viewKey={tab === 'settings' ? `settings:${page}` : tab}
      onDismiss={() => requestLeave(onClose)}
      header={
        <>
          <button
            type="button"
            onClick={() => requestLeave(onClose)}
            aria-label="Back to schedules"
            className={`-ml-1.5 ${ICON_BUTTON}`}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-primary truncate">{job.name}</h2>
            <p className="text-xs text-muted truncate">{formatTriggerSummary(job.trigger)}</p>
          </div>
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction(() => onRunNow(job.id), 'Failed to trigger schedule.')}
              aria-label="Run now"
              className={ICON_BUTTON}
            >
              <Zap className="w-5 h-5" />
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
                aria-label={isPaused ? 'Resume' : 'Pause'}
                className={ICON_BUTTON}
              >
                {isPaused ? <Play className="w-5 h-5" /> : <Pause className="w-5 h-5" />}
              </button>
            )}
            <ActionsMenu
              name={job.name}
              disabled={busy}
              onDelete={() =>
                void runAction(async () => {
                  await onDelete(job.id);
                  onClose();
                }, 'Failed to delete schedule.')
              }
            />
          </div>
        </>
      }
      toolbar={
        <div role="tablist" aria-label="Schedule sections" className="flex gap-1.5">
          {TABS.map(({ id, label }, index) => (
            <button
              key={id}
              id={tabId(id)}
              type="button"
              role="tab"
              aria-selected={tab === id}
              aria-controls={tab === id ? panelId(id) : undefined}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              onKeyDown={(e) => onTabKey(e, index)}
              className={`flex-1 ${tabClass(tab === id)}`}
            >
              {label}
            </button>
          ))}
        </div>
      }
      footer={
        tab === 'settings' ? (
          <>
            <button type="button" disabled={!dirty} onClick={resetForm} className={SECONDARY_BUTTON}>
              Discard changes
            </button>
            <button
              type="button"
              disabled={form.submitting}
              onClick={() => void form.submit()}
              className={SOLID_BUTTON}
            >
              {form.submitting ? 'Saving...' : 'Save changes'}
            </button>
          </>
        ) : undefined
      }
    >
      {feedback && <FeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)} />}

      <div
        role="tabpanel"
        id={panelId(tab)}
        aria-labelledby={tabId(tab)}
        className="space-y-5"
      >
      {tab === 'settings' && (
        <>
          <FormBackButton form={form} />
          <FormPages
            form={form}
            projects={projects}
            activeSessionId={activeSessionId}
            activeSessionTitle={activeSessionTitle}
          />
        </>
      )}
      {tab === 'status' && (
        <>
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
                  onClick={() => openSession(failedRun.sessionId!)}
                  className="inline-flex min-h-11 items-center gap-1 text-[11px] text-accent hover:underline"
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

      {skipped.length > 0 && <SkippedItems items={skipped} />}

      {/* Held issues (issue-worker jobs only) */}
      {isIssueWorkerActionEnabled(job.action) && (heldIssues.length > 0 || Boolean(heldError)) && (
        <HeldIssuesSection
          key={`held-${job.id}`}
          job={job}
          heldIssues={heldIssues}
          heldError={heldError}
          onOpenSession={openSession}
          onReleaseHeldIssue={onReleaseHeldIssue}
          onFeedback={setFeedback}
        />
      )}

        </>
      )}
      {tab === 'history' && (
        <section aria-label="Run history" className="space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-medium text-primary">Run history</h3>
            <span className="text-xs text-dim tabular-nums">{job.runCount} runs</span>
          </div>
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
                        onClick={() => openSession(run.sessionId!)}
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
        </section>
      )}
      </div>
    </FullPage>
    {(leaving || (switchRequested && dirty)) && (
      <DiscardDialog
        onKeep={() => {
          setLeaving(null);
          if (switchRequested) onCancelSwitch?.();
        }}
        onDiscard={() => {
          setLeaving(null);
          if (switchRequested) onSwitch?.();
          else leaving?.();
        }}
      />
    )}
    </>
  );
}
