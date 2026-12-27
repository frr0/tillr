import { useState } from 'react';
import type { AgentType, SharedExtensionItem, SharedExtensionsResponse } from '@tillr/shared';
import { ToggleSwitch } from './ToggleSwitch';
import { COMPACT_BUTTON } from './shapes';

const KIND_LABEL: Record<SharedExtensionItem['kind'], string> = { mcp: 'MCP', skill: 'Skill' };

export function KindBadge({ children }: { children: string }) {
  return (
    <span className="shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
      {children}
    </span>
  );
}

/** Which engines the item reaches; engines with a reason are explained on tap. */
function Availability({ item, engines }: { item: SharedExtensionItem; engines: readonly AgentType[] }) {
  const [open, setOpen] = useState(false);
  // A disabled item is inactive everywhere by choice: only engines that still load it are worth listing.
  const listed = engines.filter((a) => {
    const state = item.engines[a];
    if (!state) return false;
    return item.enabled ? !state.active : state.active;
  });
  const all = item.enabled ? 'all engines' : 'off for all engines';
  if (listed.length === 0) return <p className="text-[11px] text-zinc-500">{all}</p>;
  const label = `${item.enabled ? 'not on' : 'still on'} ${listed.join(', ')}`;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${item.name}: ${label}`}
        className="min-h-8 text-left text-[11px] text-amber-300/80 underline decoration-dotted underline-offset-2"
      >
        {label}
      </button>
      {open &&
        listed.map((a) => (
          <p key={a} className="text-[11px] text-zinc-400">
            {a}
            {item.engines[a].reason ? `: ${item.engines[a].reason}` : item.engines[a].active ? '' : ': no reason given'}
          </p>
        ))}
    </div>
  );
}

export function SharedExtensionsList({
  data,
  engines,
  busy,
  onToggle,
  canEdit,
  onEdit,
}: {
  data: SharedExtensionsResponse;
  engines: readonly AgentType[];
  busy: boolean;
  onToggle: (item: SharedExtensionItem) => void;
  canEdit: (item: SharedExtensionItem) => boolean;
  onEdit: (item: SharedExtensionItem) => void;
}) {
  return (
    <section aria-label="Shared">
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Shared</h2>
      <ul aria-label="Extensions" className="divide-y divide-white/[0.06]">
        {data.items.map((item) => (
          <li key={`${item.kind}:${item.id}`} data-testid={`shared-${item.kind}-${item.id}`} className="flex items-center gap-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-sm text-[#f4f4f5] truncate">{item.name}</span>
                <KindBadge>{KIND_LABEL[item.kind]}</KindBadge>
              </div>
              {item.summary && <p className="text-[11px] text-zinc-400 truncate">{item.summary}</p>}
              <Availability item={item} engines={engines} />
            </div>
            {item.kind === 'mcp' && canEdit(item) && (
              <button
                type="button"
                onClick={() => onEdit(item)}
                aria-label={`Edit ${item.name}`}
                disabled={busy}
                className={`${COMPACT_BUTTON} border-transparent bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300`}
              >
                Edit
              </button>
            )}
            <ToggleSwitch
              checked={item.enabled}
              label={`${item.enabled ? 'Disable' : 'Enable'} ${item.name}`}
              disabled={busy}
              onClick={() => onToggle(item)}
            />
          </li>
        ))}
        <li data-testid="shared-browser" className="py-2">
          <div className="flex items-center gap-2">
            <span className="text-sm text-[#f4f4f5]">Browser</span>
            <KindBadge>tillr</KindBadge>
            <span className={`ml-auto text-[11px] ${data.browser.connected ? 'text-emerald-300' : 'text-zinc-500'}`}>
              {data.browser.connected ? 'Connected' : 'Not connected'}
            </span>
          </div>
          <p className="text-[11px] text-zinc-500">Its tools are available in chats where Browser is turned on, including Chrome side panel chats.</p>
        </li>
      </ul>
      {data.items.length === 0 && <p className="text-xs text-zinc-500">No shared extensions yet.</p>}
    </section>
  );
}
