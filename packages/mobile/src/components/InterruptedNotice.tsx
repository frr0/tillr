import type { TurnInterruption } from '@tillr/shared';

export const RESUME_PROMPT = 'Continue from where you left off.';

export function interruptionText(reason: TurnInterruption['reason']): string {
  return reason === 'daemon_restart'
    ? 'The daemon restarted before the agent finished.'
    : 'The agent process stopped before finishing.';
}

/** Shown just above the composer when a turn was cut off; Resume asks the agent to carry on. */
export function InterruptedNotice({
  interruption,
  busy,
  onResume,
}: {
  interruption: TurnInterruption;
  busy: boolean;
  onResume: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="interrupted-notice"
      className="mx-3 mb-2 flex items-center gap-3 rounded-box bg-surface border border-default px-3.5 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-body dot before:bg-warning">Session interrupted</div>
        <div className="text-xs text-muted">{interruptionText(interruption.reason)}</div>
      </div>
      <button
        type="button"
        onClick={onResume}
        disabled={busy}
        className="shrink-0 rounded-full bg-accent text-on-accent text-xs font-medium px-3 py-1.5 active:scale-95 disabled:opacity-60 transition-all"
      >
        Resume
      </button>
    </div>
  );
}
