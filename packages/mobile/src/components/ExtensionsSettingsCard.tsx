import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import type {
  AgentType,
  ExtensionItem,
  ExtensionKind,
  ExtensionsCatalog,
  ManagedMcpConfig,
  SharedExtensionItem,
  SharedExtensionsResponse,
} from '@tillr/shared';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { countServers, entriesForScope, type McpLocation } from '../mcpServers';
import { BrowsePanel } from './BrowsePanel';
import { McpServersSettingsCard } from './McpServersSettingsCard';
import { KindBadge, SharedExtensionsList } from './SharedExtensionsList';
import { SharedSkillForm } from './SharedSkillForm';
import { ToggleSwitch } from './ToggleSwitch';
import { CARD_RADIUS, COMPACT_BUTTON, CONTROL, tabClass } from './shapes';

export const EXTENSION_ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];

type Tab = 'all' | AgentType;
const TABS: readonly Tab[] = ['all', ...EXTENSION_ENGINES];

const CATALOG_TITLE = 'Install skills & MCP servers';

/** Engine name as used in "<Engine> only". */
const engineName = (a: AgentType) => (a === 'claude' ? 'Claude' : AGENT_META[a].label);

export function catalogCount(c: ExtensionsCatalog): number {
  return c.mcps.length + c.plugins.length + (c.skills?.length ?? 0);
}

interface Props {
  config: ConnectionConfig | null;
  onCountChange?: (count: number) => void;
  onCatalogOpenChange?: (open: boolean) => void;
  /** Registers the hardware back handler while the catalog is open; it returns true when it consumed the press. */
  onBackHandlerChange?: (handler: (() => boolean) | null) => void;
}

const SOURCE_LABEL: Record<string, string> = {
  tillr: 'tillr-managed',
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
  nativeLabel,
  engineOnly,
}: {
  item: ExtensionItem;
  /** A tillr server defined for this engine alone, labelled like the other engine-only rows. */
  engineOnly?: boolean;
  kind: ExtensionKind;
  busy: boolean;
  nativeLabel?: string;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
  onEdit?: (item: ExtensionItem) => void;
}) {
  const rawSource =
    item.source === 'native' ? (nativeLabel ?? null) : item.source ? (SOURCE_LABEL[item.source] ?? item.source) : null;
  const distinct = rawSource && rawSource.toLowerCase() !== TYPE_LABEL[kind].toLowerCase() ? rawSource : null;
  const sourceLabel = [distinct, engineOnly ? nativeLabel : null].filter(Boolean).join(' · ');
  // "tillr-managed" already says it.
  const origin = item.source === 'tillr' && item.origin === 'tillr' ? null : item.origin;
  return (
    <li
      data-testid={`ext-${kind}-${item.id}`}
      className={`flex items-center gap-3 py-2 ${item.inactive ? 'opacity-50' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm text-[#f4f4f5] truncate">{item.name}</span>
          <KindBadge>{TYPE_LABEL[kind]}</KindBadge>
        </div>
        {sourceLabel && <p className="text-[11px] text-zinc-500 truncate">{sourceLabel}</p>}
        {item.summary && <p className="text-[11px] text-zinc-400 truncate">{item.summary}</p>}
        {origin && <p className="text-[11px] text-zinc-500 truncate">{origin}</p>}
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
          className={`${COMPACT_BUTTON} border-transparent bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300`}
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
  nativeLabel,
  isEngineOnly,
  label = 'Extensions',
}: {
  isEngineOnly?: (item: ExtensionItem) => boolean;
  nativeLabel?: string;
  label?: string;
  rows: Array<{ kind: ExtensionKind; item: ExtensionItem }>;
  busy: boolean;
  onToggle: (kind: ExtensionKind, item: ExtensionItem) => void;
  onEdit: (kind: ExtensionKind, item: ExtensionItem) => void;
  /** Hides Edit on managed rows that cannot be resolved to a config entry yet. */
  canEdit: (item: ExtensionItem) => boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <ul aria-label={label} className="divide-y divide-white/[0.06]">
      {rows.map(({ kind, item }) => (
        <ItemRow
          key={`${kind}:${item.id}`}
          item={item}
          kind={kind}
          busy={busy}
          onToggle={onToggle}
          nativeLabel={nativeLabel}
          engineOnly={kind === 'mcp' && item.managed && isEngineOnly?.(item)}
          onEdit={kind === 'mcp' && item.managed && canEdit(item) ? (it) => onEdit(kind, it) : undefined}
        />
      ))}
    </ul>
  );
}

export function ExtensionsSettingsCard({
  config,
  onCountChange,
  onCatalogOpenChange,
  onBackHandlerChange,
}: Props) {
  const [tab, setTab] = useState<Tab>('all');
  const agent = tab === 'all' ? null : tab;
  // The catalog is a sub-view on top of the current tab, which it returns to.
  const [browsing, setBrowsing] = useState(false);
  // Without a config the catalog cannot render, so nothing may treat it as open.
  const catalogOpen = browsing && Boolean(config);
  const previewBackRef = useRef<(() => boolean) | null>(null);
  const installButtonRef = useRef<HTMLButtonElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const wasBrowsingRef = useRef(false);
  const [shared, setShared] = useState<SharedExtensionsResponse | null>(null);
  // Daemon without the shared endpoints.
  const [sharedUnsupported, setSharedUnsupported] = useState(false);
  const [skillForm, setSkillForm] = useState(false);
  const [catalog, setCatalog] = useState<ExtensionsCatalog | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [reload, setReload] = useState(0);
  const genRef = useRef(0);
  const unsupportedRef = useRef(false);
  const cfgGenRef = useRef(0);
  const onCountRef = useRef(onCountChange);
  onCountRef.current = onCountChange;
  unsupportedRef.current = unsupported;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const configRef = useRef(config);
  configRef.current = config;
  const [mcpCfg, setMcpCfg] = useState<ManagedMcpConfig | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  // null: form closed; { target: null }: add; { target }: edit that server.
  const [form, setForm] = useState<{ target: McpLocation | null } | null>(null);
  const connected = Boolean(config?.host && config?.token);

  // Single fetch of the managed MCP config: feeds the unified rows' edit actions and the form.
  useEffect(() => {
    cfgGenRef.current += 1;
    setForm(null);
    setSkillForm(false);
    setSharedUnsupported(false);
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
      setShared(null);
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
    // The catalog loads its own data; leaving it reruns this and fetches fresh lists.
    if (browsing) {
      setLoading(false);
      return () => {
        genRef.current += 1;
      };
    }
    setLoading(true);
    // A stale toggle no longer clears this flag (its generation is gone), so reset it here.
    setToggling(false);
    if (tab === 'all') {
      client
        .getSharedExtensions()
        .then((res) => {
          if (genRef.current !== gen) return;
          setShared(res);
          setSharedUnsupported(false);
          setLoading(false);
        })
        .catch((e: unknown) => {
          if (genRef.current !== gen) return;
          setShared(null);
          setLoading(false);
          if ((e as { status?: number } | null)?.status === 404) setSharedUnsupported(true);
          else setError(e instanceof Error && e.message ? e.message : 'Failed to load extensions');
        });
      return () => {
        genRef.current += 1;
      };
    }
    client
      .getExtensionsCatalog(tab)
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
  }, [config, tab, reload, browsing]);

  // Drop the current data right away so it can never be toggled under another view.
  const dropLists = () => {
    genRef.current += 1;
    setCatalog(null);
    setShared(null);
    setError(null);
  };

  const changeTab = (next: Tab) => {
    if (next === tab) return;
    dropLists();
    setTab(next);
  };

  const openCatalog = () => {
    dropLists();
    setForm(null);
    setSkillForm(false);
    setBrowsing(true);
  };

  const closeCatalog = useCallback(() => {
    genRef.current += 1;
    setCatalog(null);
    setShared(null);
    setBrowsing(false);
  }, []);

  useEffect(() => {
    if (catalogOpen) backButtonRef.current?.focus();
    else if (wasBrowsingRef.current) installButtonRef.current?.focus();
    wasBrowsingRef.current = catalogOpen;
  }, [catalogOpen]);

  const onCatalogOpenRef = useRef(onCatalogOpenChange);
  onCatalogOpenRef.current = onCatalogOpenChange;
  useEffect(() => {
    if (!catalogOpen) return;
    onCatalogOpenRef.current?.(true);
    return () => onCatalogOpenRef.current?.(false);
  }, [catalogOpen]);

  useEffect(() => {
    if (!catalogOpen || !onBackHandlerChange) return;
    onBackHandlerChange(() => {
      // An open preview closes before the catalog does.
      if (!previewBackRef.current?.()) closeCatalog();
      return true;
    });
    return () => onBackHandlerChange(null);
  }, [catalogOpen, onBackHandlerChange, closeCatalog]);

  // Keeps the config used by the edit form in step with the daemon's enabled states.
  const refreshMcpCfg = useCallback(async () => {
    if (!config) return;
    const gen = ++cfgGenRef.current;
    try {
      const res = await new TillrClient(config).getMcpServers();
      if (cfgGenRef.current === gen) setMcpCfg(res);
    } catch (e) {
      if (cfgGenRef.current !== gen) return;
      setMcpCfg(null);
      setMcpError((e as Error).message || 'Failed to load MCP servers');
    }
  }, [config]);

  const toggle = useCallback(
    async (kind: ExtensionKind, item: ExtensionItem) => {
      if (!config || !agent) return;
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

  // Global switch: flips the row at once and restores it when the daemon refuses.
  const toggleShared = async (kind: SharedExtensionItem['kind'], id: string, enabled: boolean) => {
    if (!config) return;
    const clickAgent = agent;
    const gen = genRef.current;
    const prevShared = shared;
    const prevCatalog = catalog;
    const flip = <T extends ExtensionItem>(items: T[]): T[] =>
      items.map((i) => (i.shared && i.id === id ? { ...i, enabled } : i));
    if (prevShared) {
      setShared({
        ...prevShared,
        items: prevShared.items.map((i) => (i.kind === kind && i.id === id ? { ...i, enabled } : i)),
      });
    }
    if (prevCatalog) {
      setCatalog(
        kind === 'mcp'
          ? { ...prevCatalog, mcps: flip(prevCatalog.mcps) }
          : { ...prevCatalog, skills: flip(prevCatalog.skills) },
      );
    }
    setToggling(true);
    setError(null);
    let saved = false;
    try {
      const client = new TillrClient(config);
      const res = await client.toggleSharedExtension({ kind, id, enabled });
      saved = true;
      if (kind === 'mcp') await refreshMcpCfg();
      // Another tab may have loaded before the change landed.
      if (genRef.current !== gen) return setReload((n) => n + 1);
      if (!clickAgent) {
        setShared(res);
      } else {
        const fresh = await client.getExtensionsCatalog(clickAgent);
        if (genRef.current !== gen) return;
        setCatalog(fresh);
        onCountRef.current?.(catalogCount(fresh));
      }
    } catch (e) {
      if (genRef.current !== gen) return;
      const message = e instanceof Error ? e.message : '';
      if (saved) {
        setError(`Saved, but the list could not be refreshed: ${message}`);
        return;
      }
      setShared(prevShared);
      setCatalog(prevCatalog);
      setError(message || 'Toggle failed');
    } finally {
      if (genRef.current === gen) setToggling(false);
    }
  };

  useEffect(() => {
    if (unsupported && mcpCfg) onCountRef.current?.(countServers(mcpCfg));
  }, [unsupported, mcpCfg]);

  const onMcpSaved = useCallback((next: ManagedMcpConfig) => {
    setMcpCfg(next);
    setForm(null);
    if (!unsupportedRef.current || tabRef.current === 'all') setReload((n) => n + 1); // refresh the combined catalog and count
  }, []);

  // Where a managed row lives: in an engine tab its override wins over the common entry.
  const locate = (id: string, commonOnly = false): McpLocation | null => {
    for (const scope of !agent || commonOnly ? (['common'] as const) : ([agent, 'common'] as const)) {
      if (entriesForScope(mcpCfg, scope).some((e) => e.id === id)) return { scope, id };
    }
    return null;
  };
  const editRow = (_kind: ExtensionKind, item: ExtensionItem) => {
    const target = locate(item.id);
    if (target) openMcpForm(target);
  };
  // Only one form at a time.
  const openMcpForm = (target: McpLocation | null) => {
    setSkillForm(false);
    setForm({ target });
  };
  const openSkillForm = () => {
    setForm(null);
    setSkillForm(true);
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
  const rows = [
    ...mcps.map((item) => ({ kind: 'mcp' as const, item })),
    ...(catalog?.plugins ?? []).map((item) => ({ kind: 'plugin' as const, item })),
    ...(catalog?.skills ?? []).map((item) => ({ kind: 'skill' as const, item })),
  ];
  const sharedRows = rows.filter((r) => r.kind !== 'plugin' && r.item.shared);
  const ownRows = rows.filter((r) => !sharedRows.includes(r));
  const heading = 'text-[11px] font-semibold uppercase tracking-wide text-zinc-500';
  const addButton = `inline-flex ${CONTROL} items-center gap-1.5 bg-surface-card border border-white/[0.06] px-4 text-sm text-zinc-200 hover:bg-white/[0.04]`;

  const mcpForm = mcpCfg && form && (
    <McpServersSettingsCard
      key={form.target ? `${form.target.scope}:${form.target.id}` : 'new'}
      config={config}
      cfg={mcpCfg}
      target={form.target}
      onSaved={onMcpSaved}
      onClose={() => setForm(null)}
      revealSignal={form}
    />
  );

  if (catalogOpen && config) {
    return (
      <div className="space-y-3">
        <button
          ref={backButtonRef}
          type="button"
          onClick={closeCatalog}
          className={`inline-flex ${CONTROL} items-center gap-1 -ml-1.5 pl-1.5 pr-3 text-sm text-zinc-300 hover:bg-white/[0.06]`}
        >
          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
          Extensions
        </button>
        <h2 className="text-base font-semibold text-[#f4f4f5]">{CATALOG_TITLE}</h2>
        {error && (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        )}
        <BrowsePanel
          config={config}
          backRef={previewBackRef}
          onChanged={(kind) => {
            // The panel may outlive its config: never load another daemon's servers.
            if (configRef.current !== config) return;
            setReload((n) => n + 1);
            // Saving the old config would drop the server that was just added.
            if (kind === 'mcp') void refreshMcpCfg();
          }}
          onInstalled={(res) => {
            setShared(res);
            setSharedUnsupported(false);
          }}
        />
        {mcpError && (
          <p role="alert" className="text-[11px] text-red-400">
            {mcpError}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Extensions scope" className="flex gap-1 overflow-x-auto">
        {TABS.map((t, i) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`ext-tab-${t}`}
            aria-selected={tab === t}
            aria-controls="ext-panel"
            tabIndex={tab === t ? 0 : -1}
            onClick={() => changeTab(t)}
            onKeyDown={(e) => {
              const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              const next = TABS[(i + step + TABS.length) % TABS.length];
              changeTab(next);
              document.getElementById(`ext-tab-${next}`)?.focus();
            }}
            className={tabClass(tab === t)}
          >
            {t === 'all' ? 'All' : AGENT_META[t].label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="ext-panel" aria-labelledby={`ext-tab-${tab}`} className="space-y-4">
        {connected && (
          <button
            ref={installButtonRef}
            type="button"
            onClick={openCatalog}
            className={`flex w-full ${CONTROL} items-center gap-3 border border-white/[0.14] bg-white/[0.08] px-4 text-left text-sm font-medium text-[#f4f4f5] hover:bg-white/[0.12]`}
          >
            <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{CATALOG_TITLE}</span>
            <ChevronRight className="w-4 h-4 shrink-0 text-zinc-500" aria-hidden="true" />
          </button>
        )}
        <div className="flex flex-wrap gap-2">
          {mcpCfg && !form && (
            <button type="button" onClick={() => openMcpForm(null)} className={addButton}>
              + Custom MCP
            </button>
          )}
          {connected && !sharedUnsupported && !skillForm && (
            <button type="button" onClick={openSkillForm} className={addButton}>
              + Custom skill
            </button>
          )}
        </div>
        {form && !form.target && mcpForm}
        {config && skillForm && !sharedUnsupported && (
          <SharedSkillForm
            config={config}
            onCreated={() => {
              setSkillForm(false);
              setReload((n) => n + 1);
            }}
            onClose={() => setSkillForm(false)}
          />
        )}
        {error && (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        )}
        {loading && !catalog && !shared && <p className="text-xs text-zinc-500">Loading…</p>}
        {tab === 'all' && sharedUnsupported && (
          <p className="text-xs text-amber-300/80">Update the daemon to see shared extensions.</p>
        )}
        {tab === 'all' && shared && (
          <SharedExtensionsList
            data={shared}
            engines={EXTENSION_ENGINES}
            busy={busy}
            onToggle={(item) => void toggleShared(item.kind, item.id, !item.enabled)}
            canEdit={(item) => locate(item.id) !== null}
            onEdit={(item) => {
              const target = locate(item.id);
              if (target) openMcpForm(target);
            }}
          />
        )}
        {agent && catalog && (
          <div className="space-y-4">
            {agent === 'claude' && catalog.replacesNativeMcps && (
              <p className="text-xs text-zinc-400">
                tillr&apos;s MCP servers replace Claude&apos;s own ones, including the claude.ai connectors.
              </p>
            )}
            {sharedRows.length > 0 && (
              <section aria-label="Shared">
                <h2 className={heading}>Shared</h2>
                <p className="text-[11px] text-zinc-500">Turning these on or off applies to every engine.</p>
                <ExtensionList
                  label="Shared extensions"
                  rows={sharedRows}
                  busy={busy}
                  onToggle={(kind, item) => {
                    if (kind !== 'plugin') void toggleShared(kind, item.id, !item.enabled);
                  }}
                  onEdit={editRow}
                  canEdit={(item) => locate(item.id) !== null}
                />
              </section>
            )}
            {ownRows.length > 0 && (
              <section aria-label={`${engineName(agent)} only`}>
                <h2 className={heading}>{engineName(agent)} only</h2>
                <ExtensionList
                  rows={ownRows}
                  busy={busy}
                  nativeLabel={`${engineName(agent)} only`}
                  isEngineOnly={(item) => locate(item.id)?.scope === agent && locate(item.id, true) === null}
                  onToggle={toggle}
                  onEdit={editRow}
                  canEdit={(item) => locate(item.id) !== null}
                />
              </section>
            )}
            {rows.length === 0 && <p className="text-xs text-zinc-500">No extensions for this engine.</p>}
          </div>
        )}
        {agent && unsupported && mcpCfg && (
          <ExtensionList
            rows={[...fallbackLocations.keys()].map((item) => ({ kind: 'mcp' as const, item }))}
            busy={false}
            onToggle={toggle}
            canEdit={() => true}
            onEdit={(_k, item) => {
              const target = fallbackLocations.get(item);
              if (target) openMcpForm(target);
            }}
          />
        )}
        {agent && unsupported && mcpCfg && countServers(mcpCfg) === 0 && (
          <p className="text-xs text-zinc-500">No tillr-managed servers. Engines use their own MCP config.</p>
        )}
        {mcpError && (
          <p role="alert" className="text-[11px] text-red-400">
            {mcpError}
          </p>
        )}
        {!connected && (
          <p className={`${CARD_RADIUS} bg-surface-card border border-white/[0.06] p-4 text-sm text-zinc-400`}>
            Connect to your daemon to manage MCP servers.
          </p>
        )}
        {form?.target && mcpForm}
      </div>
    </div>
  );
}
