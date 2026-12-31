import { X } from 'lucide-react';
import type { ActionFeedback } from '../../schedules/scheduleFormat';

/** Outcome of a schedule action: red for failures, amber when there was nothing to do. */
export function FeedbackBanner({
  feedback,
  onDismiss,
  className = '',
}: {
  feedback: ActionFeedback;
  onDismiss: () => void;
  className?: string;
}) {
  const isError = feedback.kind === 'error';
  return (
    <div
      role={isError ? 'alert' : 'status'}
      className={`flex items-start gap-2 rounded-box border border-default bg-surface px-3.5 py-2.5 text-sm text-body ${className}`}
    >
      <span className={`min-w-0 flex-1 break-words dot ${isError ? 'before:bg-danger' : 'before:bg-warning'}`}>{feedback.message}</span>
      <button
        type="button"
        aria-label="Dismiss notice"
        onClick={onDismiss}
        className="shrink-0 opacity-70 hover:opacity-100"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
