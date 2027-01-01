import { SECONDARY_BUTTON } from '../browseShared';
import { CARD_RADIUS } from '../shapes';
import { useDismissLayer } from './layers';

/** Asks before unsaved values are thrown away. Back and Escape keep editing. */
export function DiscardDialog({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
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
