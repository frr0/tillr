import { useCallback, useEffect, useRef, useState } from 'react';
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
        {item.summary && <p className="text-[11px] text-zinc-400 truncate">{item.summary}</p>}
        {item.origin && <p className="text-[11px] text-zinc-500 truncate">{item.origin}</p>}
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
  busy,
  onToggle,
}: {
  title: string;
  kind: ExtensionKind;
  items: ExtensionItem[];
  busy: boolean;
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
            busy={busy}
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
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [reload, setReload] = useState(0);
  const genRef = useRef(0);
  const unsupportedRef = useRef(false);
  const mcpCountRef = useRef<number | null>(null);
  const onCountRef = useRef(onCountChange);
  onCountRef.current = onCountChange;
  unsupportedRef.current = unsupported;

  useEffect(() => {
    const gen = ++genRef.current;
    if (!config?.host || !config?.token) {
      setCatalog(null);
      setLoading(false);
      return () => {
        genRef.current += 1;
      };
    }
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch {
      setCatalog(null);
      setLoading(false);
      return () => {
        genRef.current += 1;
      };
    }
    setError(null);
    setLoading(true);
    // A stale toggle no longer clears this flag (its generation is gone), so reset it here.
    setToggling(false);
    client
      .getExtensionsCatalog(agent)
      .then((c) => {
        if (genRef.current !== gen) return;
        setCatalog(c);
        setUnsupported(false);
        setLoading(false);
        onCountRef.current?.(catalogCount(c));
      })
      .catch((e: unknown) => {
        if (genRef.current !== gen) return;
        setCatalog(null);
        setLoading(false);
        if ((e as { status?: number } | null)?.status === 404) {
          // Old daemon without the catalog endpoint: fall back to the managed MCP card only.
          setUnsupported(true);
          if (mcpCountRef.current !== null) onCountRef.current?.(mcpCountRef.current);
        } else {
          setError(e instanceof Error && e.message ? e.message : 'Failed to load extensions');
        }
      });
    return () => {
      genRef.current += 1;
    };
  }, [config, agent, reload]);

  const changeAgent = (next: AgentType) => {
    // Drop the previous engine's catalog right away so it can never be toggled under the new engine.
    genRef.current += 1;
    setCatalog(null);
    setError(null);
    setAgent(next);
  };

  const toggle = useCallback(
    async (kind: ExtensionKind, item: ExtensionItem) => {
      if (!config) return;
      const clickAgent = agent;
      const gen = genRef.current;
      let client: TillrClient;
      try {
        client = new TillrClient(config);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Toggle failed');
        return;
      }
      setToggling(true);
      setError(null);
      try {
        await client.toggleExtension({ agent: clickAgent, kind, id: item.id, enabled: !item.enabled });
        if (genRef.current !== gen) return;
        const fresh = await client.getExtensionsCatalog(clickAgent);
        if (genRef.current !== gen) return;
        setCatalog(fresh);
        onCountRef.current?.(catalogCount(fresh));
      } catch (e) {
        if (genRef.current === gen) setError(e instanceof Error ? e.message : 'Toggle failed');
      } finally {
        if (genRef.current === gen) setToggling(false);
      }
    },
    [config, agent],
  );

  const onMcpCount = useCallback((count: number) => {
    const prev = mcpCountRef.current;
    mcpCountRef.current = count;
    if (unsupportedRef.current) {
      onCountRef.current?.(count);
    } else if (prev !== null && prev !== count) {
      // The managed MCP list changed; refresh the combined catalog and count.
      setReload((n) => n + 1);
    }
  }, []);

  const nativeMcps = catalog?.mcps.filter((m) => !m.managed && m.source !== 'tillr') ?? [];
  const busy = loading || toggling;
  const empty = catalog && nativeMcps.length === 0 && catalog.plugins.length === 0 && (catalog.skills ?? []).length === 0;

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
              onChange={(e) => changeAgent(e.target.value as AgentType)}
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
      {loading && !catalog && <p className="text-xs text-zinc-500">Loading…</p>}
      {catalog && (
        <div className="space-y-4">
          <Group title="MCP" kind="mcp" items={nativeMcps} busy={busy} onToggle={toggle} />
          <Group title="Plugins" kind="plugin" items={catalog.plugins} busy={busy} onToggle={toggle} />
          <Group title="Skills" kind="skill" items={catalog.skills ?? []} busy={busy} onToggle={toggle} />
          {empty && <p className="text-xs text-zinc-500">No native extensions for this engine.</p>}
        </div>
      )}
      <McpServersSettingsCard config={config} onCountChange={onMcpCount} />
    </div>
  );
}
