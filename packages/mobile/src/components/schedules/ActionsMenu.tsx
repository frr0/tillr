import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal, Pause, Pencil, Play, Trash2, Zap } from 'lucide-react';
import { CARD_RADIUS, CONTROL } from '../shapes';
import { useDismissLayer } from './layers';

const ITEM = `flex w-full items-center gap-2.5 ${CONTROL} px-3 text-left text-sm hover:bg-white/[0.06] disabled:opacity-50`;

/** "⋯" menu with the actions of one schedule. Delete asks for confirmation first. */
export function ActionsMenu({
  name,
  disabled,
  paused,
  onRunNow,
  onTogglePause,
  onEdit,
  onDelete,
}: {
  name: string;
  disabled?: boolean;
  paused?: boolean;
  onRunNow?: () => void;
  onTogglePause?: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    setConfirming(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  useDismissLayer(open, close);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    menuRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, confirming]);

  const item = (label: string, icon: typeof Zap, action: () => void, tone = 'text-zinc-200') => {
    const Icon = icon;
    return (
      <button type="button" role="menuitem" disabled={disabled} onClick={action} className={`${ITEM} ${tone}`}>
        <Icon className="w-4 h-4 shrink-0" />
        {label}
      </button>
    );
  };
  const choose = (action: () => void) => () => {
    close();
    action();
  };

  return (
    <div className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Actions for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className={`inline-flex items-center justify-center ${CONTROL} text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100`}
      >
        <MoreHorizontal className="w-5 h-5" />
      </button>
      {open && (
        <>
          <div aria-hidden="true" data-testid="menu-backdrop" onClick={close} className="fixed inset-0 z-30" />
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Actions for ${name}`}
            className={`absolute right-0 top-full z-40 w-52 ${CARD_RADIUS} border border-white/[0.1] bg-surface-card p-1 shadow-2xl`}
          >
            {confirming ? (
              <>
                <p className="px-3 py-2 text-xs text-red-200 break-words">
                  Delete schedule &ldquo;{name}&rdquo;?
                </p>
                <button type="button" role="menuitem" onClick={close} className={`${ITEM} text-zinc-200`}>
                  Cancel
                </button>
                {item('Confirm delete', Trash2, choose(onDelete), 'text-red-300')}
              </>
            ) : (
              <>
                {onRunNow && item('Run now', Zap, choose(onRunNow))}
                {onTogglePause && item(paused ? 'Resume' : 'Pause', paused ? Play : Pause, choose(onTogglePause))}
                {item('Edit', Pencil, choose(onEdit))}
                {item('Delete', Trash2, () => setConfirming(true), 'text-red-300')}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
