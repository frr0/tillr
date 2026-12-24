import { useCallback, useEffect, useState } from 'react';
import type { AgentType, ExtensionItem, ExtensionKind, ExtensionsCatalog } from '@tillr/shared';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { McpServersSettingsCard } from './McpServersSettingsCard';
import { ToggleSwitch } from './ToggleSwitch';

export const EXTENSION_ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot'];

export function catalogCount(c: ExtensionsCatalog): number {
  return c.mcps.length + c.plugins.length + (c.skills?.length ?? 0);
}

interface Props {
  config: ConnectionConfig | null;
  onCountChange?: (count: number) => void;
}

const SOURCE_LABEL: Record<string, string> = {
  tillr: 'tillr-managed',
  native: 'native',
  plugin: 'plugin',
  'claude.ai': 'account connector',
};

function ItemRow({
  item,
  kind,
  busy,
  onToggle,
}: {
  item: ExtensionItem;
  kind: ExtensionKind;
  busy: boolean;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
}) {
  const sourceLabel = item.source ? (SOURCE_LABEL[item.source] ?? item.source) : null;
  return (
    <li
      data-testid={`ext-${kind}-${item.id}`}
      className={`flex items-center gap-3 py-2 ${item.inactive ? 'opacity-50' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm text-[#f4f4f5] truncate">{item.name}</span>
          {sourceLabel && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/[0.08] text-zinc-300 shrink-0">
              {sourceLabel}
            </span>
          )}
        </div>
        {(item.origin || item.summary) && (
          <p className="text-[11px] text-zinc-500 truncate">{item.origin ?? item.summary}</p>
        )}
        {item.inactive && item.inactiveReason && (
          <p className="text-[11px] text-amber-300/80">{item.inactiveReason}</p>
        )}
      </div>
      {item.toggleable !== false && (
        <ToggleSwitch
          checked={item.enabled}
          label={`${item.enabled ? 'Disable' : 'Enable'} ${item.name}`}
          disabled={busy}
          onClick={() => onToggle(kind, item)}
        />
      )}
    </li>
  );
}

function Group({
  title,
  kind,
  items,
  busyId,
  onToggle,
}: {
  title: string;
  kind: ExtensionKind;
  items: ExtensionItem[];
  busyId: string | null;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title}>
      <h3 className="text-xs font-medium text-zinc-400 mb-1">{title}</h3>
      <ul className="divide-y divide-white/[0.06]">
        {items.map((it) => (
          <ItemRow
            key={`${kind}:${it.id}`}
            item={it}
            kind={kind}
            busy={busyId === `${kind}:${it.id}`}
            onToggle={onToggle}
          />
        ))}
      </ul>
    </section>
  );
}

export function ExtensionsSettingsCard({ config, onCountChange }: Props) {
  const [agent, setAgent] = useState<AgentType>('claude');
  const [catalog, setCatalog] = useState<ExtensionsCatalog | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!config?.host || !config?.token) return;
    let cancelled = false;
    setError(null);
    new TillrClient(config)
      .getExtensionsCatalog(agent)
      .then((c) => {
        if (cancelled) return;
        setCatalog(c);
        setUnsupported(false);
        onCountChange?.(catalogCount(c));
      })
      .catch(() => {
        // Old daemon without the catalog endpoint: fall back to the managed MCP card only.
        if (!cancelled) {
          setCatalog(null);
          setUnsupported(true);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, agent, reload]);

  const toggle = useCallback(
    async (kind: ExtensionKind, item: ExtensionItem) => {
      if (!config) return;
      setBusyId(`${kind}:${item.id}`);
      setError(null);
      try {
        await new TillrClient(config).toggleExtension({ agent, kind, id: item.id, enabled: !item.enabled });
        const fresh = await new TillrClient(config).getExtensionsCatalog(agent);
        setCatalog(fresh);
        onCountChange?.(catalogCount(fresh));
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Toggle failed');
      } finally {
        setBusyId(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config, agent],
  );

  const nativeMcps = catalog?.mcps.filter((m) => !m.managed && m.source !== 'tillr') ?? [];

  return (
    <div className="space-y-4">
      {!unsupported && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-zinc-400">Defaults for new chats</span>
          <label className="flex items-center gap-2 text-xs text-zinc-400">
            Engine
            <select
              aria-label="Engine"
              value={agent}
              onChange={(e) => setAgent(e.target.value as AgentType)}
              className="px-2 py-1.5 rounded-md bg-[#0a0a0b] border border-white/[0.1] text-xs text-[#f4f4f5] focus:outline-none"
            >
              {EXTENSION_ENGINES.map((a) => (
                <option key={a} value={a}>
                  {AGENT_META[a].label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}
      {catalog && (
        <div className="space-y-4">
          <Group title="MCP" kind="mcp" items={nativeMcps} busyId={busyId} onToggle={toggle} />
          <Group title="Plugins" kind="plugin" items={catalog.plugins} busyId={busyId} onToggle={toggle} />
          <Group title="Skills" kind="skill" items={catalog.skills ?? []} busyId={busyId} onToggle={toggle} />
        </div>
      )}
      <McpServersSettingsCard
        config={config}
        onCountChange={unsupported || !catalog ? onCountChange : () => setReload((n) => n + 1)}
      />
    </div>
  );
}
