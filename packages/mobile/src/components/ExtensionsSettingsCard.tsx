import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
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

const TYPE_LABEL: Record<ExtensionKind, string> = { mcp: 'MCP', skill: 'Skill', plugin: 'Plugin' };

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
  const rawSource = item.source ? (SOURCE_LABEL[item.source] ?? item.source) : null;
  const sourceLabel = rawSource && rawSource.toLowerCase() !== TYPE_LABEL[kind].toLowerCase() ? rawSource : null;
  return (
    <li
      data-testid={`ext-${kind}-${item.id}`}
      className={`flex items-center gap-3 py-2 ${item.inactive ? 'opacity-50' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm text-[#f4f4f5] truncate">{item.name}</span>
        </div>
        <p className="text-[11px] text-zinc-500 truncate">
          {[TYPE_LABEL[kind], sourceLabel].filter(Boolean).join(' · ')}
        </p>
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

function ExtensionList({
  rows,
  busy,
  onToggle,
}: {
  rows: Array<{ kind: ExtensionKind; item: ExtensionItem }>;
  busy: boolean;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <ul aria-label="Extensions" className="divide-y divide-white/[0.06]">
      {rows.map(({ kind, item }) => (
        <ItemRow key={`${kind}:${item.id}`} item={item} kind={kind} busy={busy} onToggle={onToggle} />
      ))}
    </ul>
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
        <label className="relative focus-within:ring-1 focus-within:ring-accent/60 flex items-center justify-between gap-3 rounded-xl bg-surface-card border border-white/[0.06] px-4 py-3 text-sm text-zinc-200">
          <span>Engine</span>
          <span className="flex items-center gap-1 text-zinc-400 min-w-0">
            <span className="truncate">{AGENT_META[agent].label}</span>
            <ChevronRight className="w-4 h-4 shrink-0" />
          </span>
          <select
            aria-label="Engine"
            value={agent}
            onChange={(e) => changeAgent(e.target.value as AgentType)}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          >
            {EXTENSION_ENGINES.map((a) => (
              <option key={a} value={a}>
                {AGENT_META[a].label}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}
      {loading && !catalog && <p className="text-xs text-zinc-500">Loading…</p>}
      {catalog && (
        <div className="space-y-4">
          <ExtensionList
            rows={[
              ...nativeMcps.map((item) => ({ kind: 'mcp' as const, item })),
              ...catalog.plugins.map((item) => ({ kind: 'plugin' as const, item })),
              ...(catalog.skills ?? []).map((item) => ({ kind: 'skill' as const, item })),
            ]}
            busy={busy}
            onToggle={toggle}
          />
          {empty && <p className="text-xs text-zinc-500">No native extensions for this engine.</p>}
        </div>
      )}
      <McpServersSettingsCard config={config} onCountChange={onMcpCount} />
    </div>
  );
}
