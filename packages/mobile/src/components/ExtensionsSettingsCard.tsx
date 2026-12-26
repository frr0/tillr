import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Plus } from 'lucide-react';
import type {
  AgentType,
  ExtensionItem,
  ExtensionKind,
  ExtensionsCatalog,
  ManagedMcpConfig,
} from '@tillr/shared';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { countServers, entriesForScope, type McpLocation } from '../mcpServers';
import { McpServersSettingsCard } from './McpServersSettingsCard';
import { ToggleSwitch } from './ToggleSwitch';

export const EXTENSION_ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'native'];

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
  onEdit,
}: {
  item: ExtensionItem;
  kind: ExtensionKind;
  busy: boolean;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
  onEdit?: (item: ExtensionItem) => void;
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
      {onEdit && (
        <button
          type="button"
          onClick={() => onEdit(item)}
          aria-label={`Edit ${item.name}`}
          disabled={busy}
          className="text-[11px] px-2.5 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300 transition-colors disabled:opacity-50"
        >
          Edit
        </button>
      )}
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
  onEdit,
  canEdit,
}: {
  rows: Array<{ kind: ExtensionKind; item: ExtensionItem }>;
  busy: boolean;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
  onEdit: (kind: ExtensionKind, item: ExtensionItem) => void;
  /** Hides Edit on managed rows that cannot be resolved to a config entry yet. */
  canEdit: (item: ExtensionItem) => boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <ul aria-label="Extensions" className="divide-y divide-white/[0.06]">
      {rows.map(({ kind, item }) => (
        <ItemRow
          key={`${kind}:${item.id}`}
          item={item}
          kind={kind}
          busy={busy}
          onToggle={onToggle}
          onEdit={kind === 'mcp' && item.managed && canEdit(item) ? (it) => onEdit(kind, it) : undefined}
        />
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
  const onCountRef = useRef(onCountChange);
  onCountRef.current = onCountChange;
  unsupportedRef.current = unsupported;
  const [mcpCfg, setMcpCfg] = useState<ManagedMcpConfig | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  // null: form closed; { target: null }: add; { target }: edit that server.
  const [form, setForm] = useState<{ target: McpLocation | null } | null>(null);
  const connected = Boolean(config?.host && config?.token);

  // Single fetch of the managed MCP config: feeds the unified rows' edit actions and the form.
  useEffect(() => {
    setForm(null);
    setMcpError(null);
    setMcpCfg(null);
    if (!config?.host || !config?.token) return;
    let alive = true;
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch {
      return;
    }
    client
      .getMcpServers()
      .then((res) => {
        if (alive) setMcpCfg(res);
      })
      .catch((err: unknown) => {
        if (alive) setMcpError((err as Error).message || 'Failed to load MCP servers');
      });
    return () => {
      alive = false;
    };
  }, [config]);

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

  useEffect(() => {
    if (unsupported && mcpCfg) onCountRef.current?.(countServers(mcpCfg));
  }, [unsupported, mcpCfg]);

  const onMcpSaved = useCallback((next: ManagedMcpConfig) => {
    setMcpCfg(next);
    setForm(null);
    if (!unsupportedRef.current) setReload((n) => n + 1); // refresh the combined catalog and count
  }, []);

  // Where a managed row lives: an engine-specific entry overrides the common one.
  const locate = (id: string): McpLocation | null => {
    for (const scope of [agent, 'common'] as const) {
      if (entriesForScope(mcpCfg, scope).some((e) => e.id === id)) return { scope, id };
    }
    return null;
  };
  const editRow = (_kind: ExtensionKind, item: ExtensionItem) => {
    const target = locate(item.id);
    if (target) setForm({ target });
  };

  // Old daemons without the catalog endpoint: list the managed servers directly from their config.
  const fallbackLocations = new Map<ExtensionItem, McpLocation>();
  if (unsupported) {
    for (const scope of ['common', ...MANAGED_MCP_ENGINES] as const) {
      for (const e of entriesForScope(mcpCfg, scope)) {
        fallbackLocations.set(
          {
            id: `${scope}:${e.id}`,
            name: e.id,
            enabled: true,
            managed: true,
            source: 'tillr',
            origin: scope === 'common' ? 'All engines' : AGENT_META[scope].label,
            toggleable: false,
          },
          { scope, id: e.id },
        );
      }
    }
  }
  const mcps = catalog?.mcps ?? [];
  const busy = loading || toggling;
  const empty = catalog && mcps.length === 0 && catalog.plugins.length === 0 && (catalog.skills ?? []).length === 0;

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
              ...mcps.map((item) => ({ kind: 'mcp' as const, item })),
              ...catalog.plugins.map((item) => ({ kind: 'plugin' as const, item })),
              ...(catalog.skills ?? []).map((item) => ({ kind: 'skill' as const, item })),
            ]}
            busy={busy}
            onToggle={toggle}
            onEdit={editRow}
            canEdit={(item) => locate(item.id) !== null}
          />
          {empty && <p className="text-xs text-zinc-500">No extensions for this engine.</p>}
        </div>
      )}
      {unsupported && mcpCfg && (
        <ExtensionList
          rows={[...fallbackLocations.keys()].map((item) => ({ kind: 'mcp' as const, item }))}
          busy={false}
          onToggle={toggle}
          canEdit={() => true}
          onEdit={(_k, item) => {
            const target = fallbackLocations.get(item);
            if (target) setForm({ target });
          }}
        />
      )}
      {unsupported && mcpCfg && countServers(mcpCfg) === 0 && (
        <p className="text-xs text-zinc-500">No tillr-managed servers. Engines use their own MCP config.</p>
      )}
      {mcpError && (
        <p role="alert" className="text-[11px] text-red-400">
          {mcpError}
        </p>
      )}
      {!connected && (
        <p className="rounded-xl bg-surface-card border border-white/[0.06] p-4 text-sm text-zinc-400">
          Connect to your daemon to manage MCP servers.
        </p>
      )}
      {mcpCfg && form && (
        <McpServersSettingsCard
          key={form.target ? `${form.target.scope}:${form.target.id}` : 'new'}
          config={config}
          cfg={mcpCfg}
          target={form.target}
          onSaved={onMcpSaved}
          onClose={() => setForm(null)}
        />
      )}
      {mcpCfg && !form && (
        <button
          type="button"
          onClick={() => setForm({ target: null })}
          className="w-full flex items-center gap-2 rounded-xl bg-surface-card border border-white/[0.06] px-4 py-3 text-sm text-zinc-200 hover:bg-white/[0.04] text-left"
        >
          <Plus className="w-3.5 h-3.5" />
          Add MCP server
        </button>
      )}
    </div>
  );
}
