import { useCallback, useEffect, useRef, useState } from 'react';
import { ToggleSwitch } from './ToggleSwitch';
import {
  MANAGED_MCP_ENGINES,
  MANAGED_MCP_REDACTED,
  type AgentType,
  type ManagedMcpConfig,
  type ManagedMcpServer,
} from '@tillr/shared';
import { Plus, X } from 'lucide-react';
import { AGENT_META } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import {
  applyDelete,
  applyUpsert,
  countServers,
  entriesForScope,
  type McpEntry,
  type McpLocation,
  type McpScope,
} from '../mcpServers';
import { AgentIcon } from './AgentIcon';

interface McpServersSettingsCardProps {
  config: ConnectionConfig | null;
  onCountChange?: (count: number) => void;
}

type Pair = { key: string; value: string };

interface Draft {
  original: McpLocation | null;
  id: string;
  scope: McpScope;
  type: 'stdio' | 'http';
  command: string;
  args: string[];
  env: Pair[];
  url: string;
  headers: Pair[];
  autoAllow: boolean;
}

const SCOPES: ReadonlyArray<{ value: McpScope; label: string }> = [
  { value: 'common', label: 'Common (all engines)' },
  ...MANAGED_MCP_ENGINES.map((a) => ({ value: a as McpScope, label: AGENT_META[a].label })),
];

const INPUT =
  'w-full min-w-0 px-2.5 py-1.5 rounded-md bg-[#0a0a0b] border border-white/[0.1] text-xs font-mono text-[#f4f4f5] placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25] disabled:opacity-60';
const LABEL = 'block text-xs font-medium text-zinc-400 mb-1.5';
const GHOST_BTN =
  'text-[11px] px-2.5 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300 transition-colors disabled:opacity-50';

function toPairs(rec?: Record<string, string>): Pair[] {
  return Object.entries(rec ?? {}).map(([key, value]) => ({ key, value }));
}

function fromPairs(pairs: Pair[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const k = p.key.trim();
    if (k) out[k] = p.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function emptyDraft(): Draft {
  return {
    original: null,
    id: '',
    scope: 'common',
    type: 'stdio',
    command: '',
    args: [],
    env: [],
    url: '',
    headers: [],
    autoAllow: false,
  };
}

function draftFromEntry(e: McpEntry): Draft {
  const s = e.server;
  return {
    original: { scope: e.scope, id: e.id },
    id: e.id,
    scope: e.scope,
    type: s.type,
    command: s.type === 'stdio' ? s.command : '',
    args: s.type === 'stdio' ? [...(s.args ?? [])] : [],
    env: s.type === 'stdio' ? toPairs(s.env) : [],
    url: s.type === 'http' ? s.url : '',
    headers: s.type === 'http' ? toPairs(s.headers) : [],
    autoAllow: s.autoAllow === true,
  };
}

function serverFromDraft(d: Draft): ManagedMcpServer {
  if (d.type === 'http') {
    const headers = fromPairs(d.headers);
    return {
      type: 'http',
      url: d.url.trim(),
      ...(headers ? { headers } : {}),
      ...(d.autoAllow ? { autoAllow: true } : {}),
    };
  }
  const args = d.args.filter((a) => a.trim() !== '');
  const env = fromPairs(d.env);
  return {
    type: 'stdio',
    command: d.command.trim(),
    ...(args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    ...(d.autoAllow ? { autoAllow: true } : {}),
  };
}

function subtitle(s: ManagedMcpServer): string {
  return s.type === 'http' ? s.url : [s.command, ...(s.args ?? [])].join(' ');
}

function PairEditor({
  label,
  addLabel,
  pairs,
  onChange,
  disabled,
}: {
  label: string;
  addLabel: string;
  pairs: Pair[];
  onChange: (next: Pair[]) => void;
  disabled: boolean;
}) {
  // Index of a masked value cleared on focus; restored on blur if left empty.
  const clearedMask = useRef<number | null>(null);
  return (
    <div>
      <span className={LABEL}>{label}</span>
      <div className="space-y-1.5">
        {pairs.map((p, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <input
              value={p.key}
              onChange={(e) => onChange(pairs.map((q, j) => (j === i ? { ...q, key: e.target.value } : q)))}
              placeholder="KEY"
              aria-label={`${label} name ${i + 1}`}
              autoComplete="off"
              disabled={disabled}
              className={INPUT}
            />
            <input
              type="password"
              value={p.value}
              onFocus={() => {
                if (p.value === MANAGED_MCP_REDACTED) {
                  clearedMask.current = i;
                  onChange(pairs.map((q, j) => (j === i ? { ...q, value: '' } : q)));
                }
              }}
              onBlur={() => {
                if (clearedMask.current === i && p.value === '') {
                  onChange(pairs.map((q, j) => (j === i ? { ...q, value: MANAGED_MCP_REDACTED } : q)));
                }
                clearedMask.current = null;
              }}
              onChange={(e) =>
                onChange(pairs.map((q, j) => (j === i ? { ...q, value: e.target.value } : q)))
              }
              placeholder="value"
              aria-label={`${label} value ${i + 1}`}
              autoComplete="off"
              disabled={disabled}
              className={INPUT}
            />
            <button
              type="button"
              onClick={() => onChange(pairs.filter((_, j) => j !== i))}
              aria-label={`Remove ${label} ${i + 1}`}
              disabled={disabled}
              className="p-1 text-zinc-400 hover:text-zinc-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => onChange([...pairs, { key: '', value: '' }])}
          disabled={disabled}
          className={GHOST_BTN}
        >
          {addLabel}
        </button>
      </div>
    </div>
  );
}

export function McpServersSettingsCard({ config, onCountChange }: McpServersSettingsCardProps) {
  const [cfg, setCfg] = useState<ManagedMcpConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const genRef = useRef(0);
  const onCountRef = useRef(onCountChange);
  onCountRef.current = onCountChange;

  const connected = Boolean(config?.host && config?.token);

  const accept = useCallback((next: ManagedMcpConfig) => {
    setCfg(next);
    onCountRef.current?.(countServers(next));
  }, []);

  useEffect(() => {
    const gen = ++genRef.current;
    setDraft(null);
    setFormError(null);
    setLoadError(null);
    if (!config?.host || !config?.token) {
      setCfg(null);
      setLoading(false);
      return () => {
        genRef.current += 1;
      };
    }
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch {
      return () => {
        genRef.current += 1;
      };
    }
    setLoading(true);
    client
      .getMcpServers()
      .then((res) => {
        if (genRef.current !== gen) return;
        accept(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (genRef.current !== gen) return;
        setLoadError((err as Error).message || 'Failed to load MCP servers');
        setLoading(false);
      });
    return () => {
      genRef.current += 1;
    };
  }, [config, accept]);

  const persist = async (next: ManagedMcpConfig, onDone: () => void) => {
    if (!config) return;
    const gen = ++genRef.current;
    setSaving(true);
    setFormError(null);
    try {
      const res = await new TillrClient(config).setMcpServers(next);
      if (genRef.current !== gen) return;
      accept(res);
      onDone();
    } catch (err) {
      if (genRef.current !== gen) return;
      setFormError((err as Error).message || 'Failed to save MCP servers');
    } finally {
      if (genRef.current === gen) setSaving(false);
    }
  };

  const closeForm = () => {
    setDraft(null);
    setFormError(null);
    setConfirmingDelete(false);
  };

  const handleSave = () => {
    if (!draft || !cfg) return;
    const id = draft.id.trim();
    if (!id) {
      setFormError('Server ID is required.');
      return;
    }
    const target = { scope: draft.scope, id };
    const moved =
      !draft.original || draft.original.scope !== target.scope || draft.original.id !== target.id;
    if (moved && entriesForScope(cfg, target.scope).some((e) => e.id === id)) {
      setFormError(`A server with ID "${id}" already exists in this scope.`);
      return;
    }
    void persist(applyUpsert(cfg, draft.original, target, serverFromDraft(draft)), closeForm);
  };

  const handleDelete = () => {
    if (!draft?.original || !cfg) return;
    void persist(applyDelete(cfg, draft.original), closeForm);
  };

  const patch = (p: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...p } : d));

  if (!connected) {
    return (
      <div className="rounded-xl bg-surface-card border border-white/[0.06] p-4 text-sm text-zinc-400">
        Connect to your daemon to manage MCP servers.
      </div>
    );
  }

  if (draft) {
    const editing = draft.original !== null;
    return (
      <form
        aria-label={editing ? 'Edit server' : 'Add server'}
        onSubmit={(e) => {
          e.preventDefault();
          handleSave();
        }}
        className="space-y-4 rounded-xl bg-surface-card border border-white/[0.06] p-4"
      >
        <h2 className="text-sm font-semibold text-[#f4f4f5]">
          {editing ? 'Edit server' : 'Add server'}
        </h2>

        <div>
          <label htmlFor="mcp-id" className={LABEL}>
            ID
          </label>
          <input
            id="mcp-id"
            value={draft.id}
            onChange={(e) => patch({ id: e.target.value })}
            readOnly={editing}
            autoComplete="off"
            placeholder="playwright"
            className={INPUT}
          />
        </div>

        <div>
          <label htmlFor="mcp-scope" className={LABEL}>
            Scope
          </label>
          <select
            id="mcp-scope"
            value={draft.scope}
            onChange={(e) => patch({ scope: e.target.value as McpScope })}
            className={INPUT}
          >
            {SCOPES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>

        <fieldset>
          <legend className={LABEL}>Transport</legend>
          <div className="flex gap-4 text-xs text-zinc-200">
            {(['stdio', 'http'] as const).map((t) => (
              <label key={t} className="inline-flex items-center gap-1.5">
                <input
                  type="radio"
                  name="mcp-transport"
                  value={t}
                  checked={draft.type === t}
                  onChange={() => patch({ type: t })}
                />
                {t}
              </label>
            ))}
          </div>
        </fieldset>

        {draft.type === 'stdio' ? (
          <>
            <div>
              <label htmlFor="mcp-command" className={LABEL}>
                Command
              </label>
              <input
                id="mcp-command"
                value={draft.command}
                onChange={(e) => patch({ command: e.target.value })}
                autoComplete="off"
                placeholder="npx"
                className={INPUT}
              />
            </div>
            <div>
              <span className={LABEL}>Args</span>
              <div className="space-y-1.5">
                {draft.args.map((a, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <input
                      value={a}
                      onChange={(e) =>
                        patch({ args: draft.args.map((x, j) => (j === i ? e.target.value : x)) })
                      }
                      aria-label={`Arg ${i + 1}`}
                      autoComplete="off"
                      className={INPUT}
                    />
                    <button
                      type="button"
                      onClick={() => patch({ args: draft.args.filter((_, j) => j !== i) })}
                      aria-label={`Remove arg ${i + 1}`}
                      className="p-1 text-zinc-400 hover:text-zinc-100 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => patch({ args: [...draft.args, ''] })}
                  className={GHOST_BTN}
                >
                  + arg
                </button>
              </div>
              <p className="mt-1.5 text-[11px] text-zinc-500">
                Don&apos;t put secrets in args — use env.
              </p>
            </div>
            <PairEditor
              label="Env"
              addLabel="+ env var"
              pairs={draft.env}
              onChange={(env) => patch({ env })}
              disabled={saving}
            />
          </>
        ) : (
          <>
            <div>
              <label htmlFor="mcp-url" className={LABEL}>
                URL
              </label>
              <input
                id="mcp-url"
                value={draft.url}
                onChange={(e) => patch({ url: e.target.value })}
                autoComplete="off"
                placeholder="https://…"
                className={INPUT}
              />
            </div>
            <PairEditor
              label="Headers"
              addLabel="+ header"
              pairs={draft.headers}
              onChange={(headers) => patch({ headers })}
              disabled={saving}
            />
          </>
        )}

        <div>
          <div className="flex items-center justify-between gap-3 text-xs text-zinc-200">
            <span>Auto-allow tools</span>
            <ToggleSwitch
              checked={draft.autoAllow}
              label="Auto-allow tools"
              disabled={saving}
              onClick={() => patch({ autoAllow: !draft.autoAllow })}
            />
          </div>
          <p className="mt-1.5 text-[11px] text-zinc-500">
            Claude Code only; Antigravity, OpenCode, Codex, and delegated sessions still ask.
          </p>
        </div>

        {formError && (
          <p role="alert" className="text-[11px] text-red-400">
            {formError}
          </p>
        )}

        <div className="flex items-center justify-between gap-2">
          {editing ? (
            confirmingDelete ? (
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={saving}
                  className="text-[11px] px-2.5 py-1.5 rounded-md bg-red-500/25 hover:bg-red-500/35 text-red-200 disabled:opacity-50"
                >
                  Confirm delete
                </button>
                <button type="button" onClick={() => setConfirmingDelete(false)} disabled={saving} className={GHOST_BTN}>
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                disabled={saving}
                className="text-[11px] px-2.5 py-1.5 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-300 disabled:opacity-50"
              >
                Delete
              </button>
            )
          ) : (
            <span />
          )}
          <span className="flex items-center gap-1.5">
            <button type="button" onClick={closeForm} disabled={saving} className={GHOST_BTN}>
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="text-[11px] font-medium px-2.5 py-1.5 rounded-md bg-accent/20 hover:bg-accent/30 text-accent-soft border border-accent/30 transition-colors disabled:opacity-50"
            >
              Save
            </button>
          </span>
        </div>
      </form>
    );
  }

  const groups: Array<{ scope: McpScope; label: string; agent?: AgentType }> = [
    { scope: 'common', label: 'Common (all engines)' },
    ...MANAGED_MCP_ENGINES.map((a) => ({
      scope: a as McpScope,
      label: `${AGENT_META[a].label} only`,
      agent: a,
    })),
  ];
  const total = countServers(cfg);

  return (
    <div className="space-y-4">
      <p className="text-xs text-zinc-400">
        tillr-managed servers are injected per session (replaces Claude Code&apos;s config; merges on other engines). On OpenCode and Codex, managed credentials are passed via the engine process environment and Codex merges keys over ~/.codex/config.toml.
      </p>

      {loading && <p className="text-xs text-zinc-500">Loading…</p>}
      {loadError && (
        <p role="alert" className="text-[11px] text-red-400">
          {loadError}
        </p>
      )}

      {cfg && total === 0 && (
        <p className="rounded-xl bg-surface-card border border-white/[0.06] p-4 text-sm text-zinc-400">
          No tillr-managed servers. Engines use their own MCP config.
        </p>
      )}

      {cfg &&
        total > 0 &&
        groups.map((g) => {
          const items = entriesForScope(cfg, g.scope);
          if (g.scope === 'common' && items.length === 0) return null;
          return (
            <section key={g.scope} aria-label={g.label} className="space-y-1.5">
              <h2 className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                {g.agent && <AgentIcon agent={g.agent} />}
                {items.length === 0 ? `${g.label} (none)` : g.label}
              </h2>
              {items.length > 0 && <ul className="rounded-xl bg-surface-card border border-white/[0.06] divide-y divide-white/[0.06]">
                {items.map((e) => (
                  <li key={e.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setFormError(null);
                        setConfirmingDelete(false);
                        setDraft(draftFromEntry(e));
                      }}
                      aria-label={`Edit ${e.id}`}
                      className="w-full text-left px-3 py-2.5 hover:bg-white/[0.04]"
                    >
                      <span className="flex items-center gap-2 text-sm text-[#f4f4f5]">
                        <span className="truncate">{e.id}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.08] text-zinc-300">
                          {e.server.type}
                        </span>
                        <span className="text-[10px] text-zinc-400">
                          {e.server.autoAllow ? 'auto ✓' : 'auto ✗'}
                        </span>
                      </span>
                      <span className="block truncate text-[11px] font-mono text-zinc-500">
                        {subtitle(e.server)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>}
            </section>
          );
        })}

      {cfg && (
        <button
          type="button"
          onClick={() => {
            setFormError(null);
            setDraft(emptyDraft());
          }}
          className="w-full flex items-center gap-2 rounded-xl bg-surface-card border border-white/[0.06] px-4 py-3 text-sm text-zinc-200 hover:bg-white/[0.04] text-left"
        >
          <Plus className="w-3.5 h-3.5" />
          Add MCP server
        </button>
      )}
    </div>
  );
}
