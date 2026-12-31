import { BottomSheet } from './BottomSheet';
import { TILLR_COMMANDS } from '../slashCommands';

/** Lists the slash commands the mobile app supports (from the shared registry). */
export function SlashHelpSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <BottomSheet open={open} onClose={onClose} title="Slash commands">
      <div className="-mx-5 -my-4 divide-y divide-default">
        {TILLR_COMMANDS.map((c) => (
          <div key={c.name} className="px-5 py-2.5">
            <div className="text-sm text-primary">/{c.name}</div>
            <div className="text-xs text-dim">{c.description}</div>
          </div>
        ))}
      </div>
    </BottomSheet>
  );
}
