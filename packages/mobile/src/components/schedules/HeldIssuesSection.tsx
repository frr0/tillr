import { useEffect, useRef, useState } from 'react';
import type { HeldIssue, ReleaseHeldIssueResponse, ScheduleJob } from '@tillr/shared';
import { ExternalLink } from 'lucide-react';
import { SECONDARY_BUTTON } from '../browseShared';
import { CARD_RADIUS, COMPACT_BUTTON } from '../shapes';
import { Collapsible } from './fields';
import { useDismissLayer } from './layers';
import {
  describeActionFailure,
  formatHeldIssueMeta,
  formatHeldIssueReason,
  heldIssueDotClass,
  isUnpublishedWorkConfirmError,
  type ActionFeedback,
} from '../../schedules/scheduleFormat';

export interface HeldIssuesSectionProps {
  job: ScheduleJob;
  heldIssues: HeldIssue[];
  heldError?: string | null;
  onOpenSession: (sessionId: string, job: ScheduleJob) => void;
  onReleaseHeldIssue?: (
    jobId: string,
    issueNumber: number,
    confirmUnpublished?: boolean,
  ) => Promise<ReleaseHeldIssueResponse>;
  onFeedback: (feedback: ActionFeedback | null) => void;
}

export function HeldIssuesSection({
  job,
  heldIssues,
  heldError,
  onOpenSession,
  onReleaseHeldIssue,
  onFeedback,
}: HeldIssuesSectionProps) {
  const [confirmingIssue, setConfirmingIssue] = useState<number | null>(null);
  const [releasingIssue, setReleasingIssue] = useState<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useDismissLayer(confirmingIssue !== null && releasingIssue === null, () => {
    setConfirmingIssue(null);
  });

  useEffect(() => {
    if (confirmingIssue === null) return;
    const item = heldIssues.find((h) => h.issueNumber === confirmingIssue);
    if (!item || !item.releasable) {
      setConfirmingIssue(null);
    }
  }, [confirmingIssue, heldIssues]);

  const executeRelease = async (issueNumber: number, confirmUnpublished: boolean) => {
    if (!onReleaseHeldIssue) return;
    setReleasingIssue(issueNumber);
    onFeedback(null);
    try {
      const res = await onReleaseHeldIssue(job.id, issueNumber, confirmUnpublished);
      if (!mountedRef.current) return;
      setConfirmingIssue((prev) => (prev === issueNumber ? null : prev));
      onFeedback({
        kind: 'info',
        message: res.released
          ? `Released #${issueNumber}. Worktree and branch were kept on disk.`
          : `#${issueNumber} was already released.`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      if (isUnpublishedWorkConfirmError(err)) {
        setConfirmingIssue(issueNumber);
      } else {
        setConfirmingIssue((prev) => (prev === issueNumber ? null : prev));
        onFeedback(describeActionFailure(err, `Failed to release #${issueNumber}.`));
      }
    } finally {
      if (mountedRef.current) {
        setReleasingIssue((prev) => (prev === issueNumber ? null : prev));
      }
    }
  };

  const handleReleaseClick = (item: HeldIssue) => {
    if (!item.releasable || releasingIssue !== null || !onReleaseHeldIssue) return;
    if (item.hasUnpublishedWork) {
      setConfirmingIssue(item.issueNumber);
      return;
    }
    void executeRelease(item.issueNumber, false);
  };

  return (
    <Collapsible
      label="Held issues"
      title={`Held issues (${heldIssues.length})`}
      defaultOpen
    >
      {heldError && (
        <p role="alert" className="text-[11px] text-body break-words dot before:bg-danger">
          {heldError}
        </p>
      )}
      {heldIssues.length > 0 && (
        <div className="space-y-2">
          {heldIssues.map((item) => {
            const isReleasing = releasingIssue === item.issueNumber;
            const isConfirming = confirmingIssue === item.issueNumber;
            return (
              <div
                key={`${item.issueNumber}-${item.runId}`}
                className={`${CARD_RADIUS} bg-surface border border-default p-3 space-y-2 text-xs`}
              >
                <div className="space-y-1">
                  <p className="font-medium text-primary break-words">
                    #{item.issueNumber}
                    {item.issueTitle ? ` ${item.issueTitle}` : ''}
                  </p>
                  <p className={`text-body break-words dot ${heldIssueDotClass(item)}`}>
                    {formatHeldIssueReason(item)}
                  </p>
                  <p className="text-[11px] text-dim break-words">
                    {formatHeldIssueMeta(item, job.id)}
                  </p>
                </div>

                {isConfirming ? (
                  <div className="rounded-box border border-default bg-elevated p-3 space-y-2.5">
                    <p className="text-[11px] text-body break-words dot before:bg-warning">
                      This worktree has uncommitted or unpushed changes. Releasing #
                      {item.issueNumber} lets another run pick it up; the existing worktree and
                      branch will not be deleted.
                    </p>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={releasingIssue !== null}
                        onClick={() => setConfirmingIssue(null)}
                        className={SECONDARY_BUTTON}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={releasingIssue !== null}
                        onClick={() => void executeRelease(item.issueNumber, true)}
                        className={`${COMPACT_BUTTON} border-default hover:bg-surface text-danger font-medium`}
                      >
                        {isReleasing ? 'Releasing…' : 'Release anyway'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    {item.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(item.sessionId!, job)}
                        className={`${SECONDARY_BUTTON} gap-1.5`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open chat
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!item.releasable || releasingIssue !== null || !onReleaseHeldIssue}
                      onClick={() => handleReleaseClick(item)}
                      className={SECONDARY_BUTTON}
                    >
                      {isReleasing ? 'Releasing…' : 'Release'}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Collapsible>
  );
}
