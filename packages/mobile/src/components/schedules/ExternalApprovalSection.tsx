import { useEffect, useRef, useState } from 'react';
import type {
  DecideExternalApprovalRequest,
  PendingExternalApproval,
  ScheduleJob,
} from '@tillr/shared';
import { ExternalLink } from 'lucide-react';
import { SOLID_BUTTON } from '../browseShared';
import { CARD_RADIUS, COMPACT_BUTTON } from '../shapes';
import {
  describeActionFailure,
  isHttpUrl,
  type ActionFeedback,
} from '../../schedules/scheduleFormat';

export interface ExternalApprovalSectionProps {
  jobId: string;
  pending: PendingExternalApproval;
  onDecide?: (id: string, body: DecideExternalApprovalRequest) => Promise<ScheduleJob>;
  onFeedback: (feedback: ActionFeedback | null) => void;
}

export function ExternalApprovalSection({
  jobId,
  pending,
  onDecide,
  onFeedback,
}: ExternalApprovalSectionProps) {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const decide = async (decision: DecideExternalApprovalRequest['decision']) => {
    if (!onDecide || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    onFeedback(null);
    try {
      await onDecide(jobId, { key: pending.key, decision });
    } catch (err) {
      // Reported even if the reload after a 409 already removed this card.
      onFeedback(describeActionFailure(err, `Failed to ${decision} #${pending.number}.`));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <section
      aria-label="Approval needed"
      className={`${CARD_RADIUS} bg-surface border border-default p-4 space-y-2 text-xs`}
    >
      <h3 className="font-medium text-primary dot before:bg-warning">Approval needed</h3>
      <p className="text-body break-words">
        {pending.kind === 'pr' ? 'PR' : 'Issue'} #{pending.number}: {pending.title}
      </p>
      <p className="text-[11px] text-muted break-words">
        {pending.author ? `Opened by @${pending.author}` : 'Unknown author'}
      </p>
      {isHttpUrl(pending.url) && (
        <a
          href={pending.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1 text-accent underline break-all"
        >
          <ExternalLink className="w-3.5 h-3.5 shrink-0" />
          {pending.url}
        </a>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy || !onDecide}
          onClick={() => void decide('reject')}
          className={`${COMPACT_BUTTON} border-default hover:bg-elevated text-danger font-medium`}
        >
          Reject
        </button>
        <button
          type="button"
          disabled={busy || !onDecide}
          onClick={() => void decide('approve')}
          className={SOLID_BUTTON}
        >
          Approve
        </button>
      </div>
    </section>
  );
}
