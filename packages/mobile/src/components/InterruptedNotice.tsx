import type { TurnInterruption } from '@shellgui/shared';
import { AlertTriangle } from 'lucide-react';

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
      className="mx-3 mb-2 flex items-center gap-3 rounded-2xl bg-amber-500/10 border border-amber-500/25 px-3.5 py-2.5"
    >
      <AlertTriangle className="w-4 h-4 shrink-0 text-amber-300" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-amber-100">Session interrupted</div>
        <div className="text-xs text-amber-100/80">{interruptionText(interruption.reason)}</div>
      </div>
      <button
        type="button"
        onClick={onResume}
        disabled={busy}
        className="shrink-0 rounded-full bg-[#d97757] text-[#171715] text-xs font-medium px-3 py-1.5 active:scale-95 disabled:opacity-60 transition-all"
      >
        Resume
      </button>
    </div>
  );
}
