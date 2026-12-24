import { useEffect, useRef, useState } from 'react';
import type {
  AgentQuota,
  AgentType,
  ModelOption,
  NativeBillingMode,
  NativeConfigInfo,
  ProviderKeyInfo,
  QuotaResponse,
  UpdateNativeConfigRequest,
} from '@tillr/shared';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { AGENT_META, AGENT_ORDER, AGENT_SUBSCRIPTION } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { AgentIcon } from './AgentIcon';

interface ModelsSettingsCardProps {
  config: ConnectionConfig | null;
  /** Controlled subscription page (null = list). Falls back to internal state when omitted. */
  selectedAgent?: AgentType | null;
  onSelectedAgentChange?: (agent: AgentType | null) => void;
}

interface ProviderModelsState {
  loading: boolean;
  plan?: string;
  models: ModelOption[];
  error?: boolean;
}

interface NativeDraft {
  billingMode: NativeBillingMode;
  baseUrl: string;
  model: string;
  localBaseUrl: string;
  localModel: string;
}

function draftFromNativeConfig(cfg: NativeConfigInfo | null): NativeDraft {
  return {
    billingMode: cfg?.billingMode ?? 'api-key',
    baseUrl: cfg?.baseUrl ?? '',
    model: cfg?.model ?? '',
    localBaseUrl: cfg?.localBaseUrl ?? '',
    localModel: cfg?.localModel ?? '',
  };
}

function mapKeys(keys: ProviderKeyInfo[]): Partial<Record<AgentType, ProviderKeyInfo>> {
  const next: Partial<Record<AgentType, ProviderKeyInfo>> = {};
  for (const item of keys) {
    next[item.agent] = item;
  }
  return next;
}

function quotaTextColor(pct: number | null): string {
  if (pct === null) return 'text-zinc-500';
  if (pct <= 15) return 'text-red-400';
  if (pct <= 40) return 'text-amber-300';
  return 'text-emerald-300';
}

function pctLabel(pct: number | null): string {
  return pct === null ? '--' : `${pct}%`;
}

function QuotaSummaryRow({ data }: { data: AgentQuota }) {
  const hasPrimary = data.fiveHourRemaining !== null || data.weeklyRemaining !== null;
  const hasSecondary = Boolean(
    data.secondary &&
      (data.secondary.fiveHourRemaining !== null || data.secondary.weeklyRemaining !== null),
  );

  if (!hasPrimary && !hasSecondary) {
    return data.error ? (
      <p className="text-[11px] text-zinc-500">Quota unavailable</p>
    ) : null;
  }

  return (
    <div className="space-y-1">
      {hasPrimary && (
        <div className="flex items-center justify-between gap-2 text-xs rounded-lg bg-[#0a0a0b] border border-white/[0.05] px-2.5 py-1.5">
          <span className="text-zinc-400">Quota left</span>
          <span className="font-mono">
            <span className="text-zinc-500 mr-1">5h</span>
            <span className={quotaTextColor(data.fiveHourRemaining)}>
              {pctLabel(data.fiveHourRemaining)}
            </span>
            <span className="text-zinc-600 mx-1.5">·</span>
            <span className="text-zinc-500 mr-1">7d</span>
            <span className={quotaTextColor(data.weeklyRemaining)}>
              {pctLabel(data.weeklyRemaining)}
            </span>
          </span>
        </div>
      )}
      {hasSecondary && data.secondary && (
        <div className="flex items-center justify-between gap-2 text-[11px] px-2.5">
          <span className="text-zinc-200/85 truncate">+ {data.secondary.label}</span>
          <span className="font-mono shrink-0">
            <span className={quotaTextColor(data.secondary.fiveHourRemaining)}>
              {pctLabel(data.secondary.fiveHourRemaining)}
            </span>
            <span className="text-zinc-600 mx-1">·</span>
            <span className={quotaTextColor(data.secondary.weeklyRemaining)}>
              {pctLabel(data.secondary.weeklyRemaining)}
            </span>
          </span>
        </div>
      )}
    </div>
  );
}

export function ModelsSettingsCard({
  config,
  selectedAgent: controlledAgent,
  onSelectedAgentChange,
}: ModelsSettingsCardProps) {
  const isConnected = Boolean(config?.host && config?.token);
  const [internalAgent, setInternalAgent] = useState<AgentType | null>(null);
  const selectedAgent = controlledAgent === undefined ? internalAgent : controlledAgent;
  const [modelsOpen, setModelsOpen] = useState(false);
  const selectAgent = (agent: AgentType | null) => {
    if (controlledAgent === undefined) setInternalAgent(agent);
    onSelectedAgentChange?.(agent);
  };

  useEffect(() => {
    setModelsOpen(false);
  }, [selectedAgent]);

  const [quota, setQuota] = useState<QuotaResponse | null>(null);
  const [modelsByAgent, setModelsByAgent] = useState<
    Partial<Record<AgentType, ProviderModelsState>>
  >({});
  const [keysByAgent, setKeysByAgent] = useState<Partial<Record<AgentType, ProviderKeyInfo>>>({});
  const [editingAgent, setEditingAgent] = useState<AgentType | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [savingByAgent, setSavingByAgent] = useState<Partial<Record<AgentType, boolean>>>({});
  const [keyErrors, setKeyErrors] = useState<Partial<Record<AgentType, string>>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [nativeConfig, setNativeConfig] = useState<NativeConfigInfo | null>(null);
  const [nativeDraft, setNativeDraft] = useState<NativeDraft | null>(null);
  const [nativeSaving, setNativeSaving] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);

  const genRef = useRef(0);
  const keysGenRef = useRef(0);
  const modelGenRef = useRef<Partial<Record<AgentType, number>>>({});
  const editingAgentRef = useRef<AgentType | null>(null);

  useEffect(() => {
    editingAgentRef.current = editingAgent;
  }, [editingAgent]);

  useEffect(() => {
    const gen = ++genRef.current;
    const keysGen = ++keysGenRef.current;

    if (!config?.host || !config?.token) {
      setQuota(null);
      setModelsByAgent({});
      setKeysByAgent({});
      setSavingByAgent({});
      editingAgentRef.current = null;
      setEditingAgent(null);
      setKeyDraft('');
      setKeyErrors({});
      setNativeConfig(null);
      setNativeDraft(null);
      setNativeError(null);
      return () => {
        genRef.current += 1;
        keysGenRef.current += 1;
      };
    }

    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch {
      return () => {
        genRef.current += 1;
        keysGenRef.current += 1;
      };
    }

    const batchModelGen: Partial<Record<AgentType, number>> = {};
    for (const agent of AGENT_ORDER) {
      batchModelGen[agent] = (modelGenRef.current[agent] ?? 0) + 1;
      modelGenRef.current[agent] = batchModelGen[agent];
    }

    setModelsByAgent(
      Object.fromEntries(AGENT_ORDER.map((a) => [a, { loading: true, models: [] }])),
    );

    client
      .getQuota()
      .then((res) => {
        if (genRef.current === gen) setQuota(res);
      })
      .catch(() => {
        if (genRef.current === gen) setQuota(null);
      });

    client
      .getProviderKeys()
      .then((res) => {
        if (genRef.current === gen && keysGenRef.current === keysGen) {
          setKeysByAgent(mapKeys(res.keys ?? []));
        }
      })
      .catch(() => {
        if (genRef.current === gen && keysGenRef.current === keysGen) {
          setKeysByAgent({});
        }
      });

    const loadModels = async (agent: AgentType) => {
      if (agent !== 'native') return client.listModels(agent);
      let mode: NativeBillingMode = 'api-key';
      try {
        const cfg = await client.getNativeConfig();
        mode = cfg.billingMode;
        if (genRef.current === gen) {
          setNativeConfig(cfg);
          setNativeDraft(draftFromNativeConfig(cfg));
        }
      } catch {
        if (genRef.current === gen) {
          setNativeConfig(null);
          setNativeDraft(draftFromNativeConfig(null));
        }
      }
      return client.listModels(agent, { billingMode: mode });
    };

    Promise.allSettled(AGENT_ORDER.map((agent) => loadModels(agent))).then((results) => {
      if (genRef.current !== gen) return;
      setModelsByAgent((prev) => {
        const next: Partial<Record<AgentType, ProviderModelsState>> = { ...prev };
        results.forEach((result, idx) => {
          const agent = AGENT_ORDER[idx];
          if (modelGenRef.current[agent] !== batchModelGen[agent]) return;
          if (result.status === 'fulfilled') {
            next[agent] = {
              loading: false,
              plan: result.value.plan,
              models: result.value.models ?? [],
            };
          } else {
            next[agent] = { loading: false, models: [], error: true };
          }
        });
        return next;
      });
    });

    return () => {
      genRef.current += 1;
      keysGenRef.current += 1;
    };
  }, [config?.host, config?.port, config?.token, refreshTick]);

  const refreshAgentModels = (
    client: TillrClient,
    agent: AgentType,
    gen: number,
    billingMode?: NativeBillingMode,
  ) => {
    const modelGen = (modelGenRef.current[agent] ?? 0) + 1;
    modelGenRef.current[agent] = modelGen;

    setModelsByAgent((prev) => ({
      ...prev,
      [agent]: { ...prev[agent], loading: true, models: prev[agent]?.models ?? [], error: false },
    }));
    const request =
      agent === 'native'
        ? client.listModels(agent, {
            billingMode: billingMode ?? nativeConfig?.billingMode ?? 'api-key',
          })
        : client.listModels(agent);
    request
      .then((res) => {
        if (genRef.current !== gen || modelGenRef.current[agent] !== modelGen) return;
        setModelsByAgent((prev) => ({
          ...prev,
          [agent]: {
            loading: false,
            plan: res.plan,
            models: res.models ?? [],
          },
        }));
      })
      .catch(() => {
        if (genRef.current !== gen || modelGenRef.current[agent] !== modelGen) return;
        setModelsByAgent((prev) => ({
          ...prev,
          [agent]: { loading: false, models: [], error: true },
        }));
      });
  };

  const openEditor = (agent: AgentType) => {
    editingAgentRef.current = agent;
    setEditingAgent(agent);
    setKeyDraft('');
    setKeyErrors((prev) => ({ ...prev, [agent]: undefined }));
  };

  const cancelEditor = (agent: AgentType) => {
    if (editingAgentRef.current === agent) {
      editingAgentRef.current = null;
      setKeyDraft('');
    }
    setEditingAgent((cur) => (cur === agent ? null : cur));
    setKeyErrors((prev) => ({ ...prev, [agent]: undefined }));
  };

  const saveKey = async (agent: AgentType) => {
    if (!config) return;
    const trimmed = keyDraft.trim();
    if (!trimmed) return;
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch (err) {
      setKeyErrors((prev) => ({ ...prev, [agent]: (err as Error).message || 'Invalid config' }));
      return;
    }

    const gen = genRef.current;
    const keysGen = ++keysGenRef.current;

    setSavingByAgent((prev) => ({ ...prev, [agent]: true }));
    setKeyErrors((prev) => ({ ...prev, [agent]: undefined }));
    try {
      const res = await client.setProviderKey(agent, trimmed);
      if (genRef.current !== gen || keysGenRef.current !== keysGen) return;
      setKeysByAgent(mapKeys(res.keys ?? []));
      if (editingAgentRef.current === agent) {
        editingAgentRef.current = null;
        setKeyDraft('');
        setEditingAgent((cur) => (cur === agent ? null : cur));
      }
      refreshAgentModels(
        client,
        agent,
        gen,
        agent === 'native' ? (nativeConfig?.billingMode ?? 'api-key') : undefined,
      );
    } catch (err) {
      if (genRef.current !== gen || keysGenRef.current !== keysGen) return;
      setKeyErrors((prev) => ({
        ...prev,
        [agent]: (err as Error).message || 'Failed to save API key',
      }));
    } finally {
      if (genRef.current === gen) {
        setSavingByAgent((prev) => ({ ...prev, [agent]: false }));
      }
    }
  };

  const removeKey = async (agent: AgentType) => {
    if (!config) return;
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch (err) {
      setKeyErrors((prev) => ({ ...prev, [agent]: (err as Error).message || 'Invalid config' }));
      return;
    }

    const gen = genRef.current;
    const keysGen = ++keysGenRef.current;

    setSavingByAgent((prev) => ({ ...prev, [agent]: true }));
    setKeyErrors((prev) => ({ ...prev, [agent]: undefined }));
    try {
      const res = await client.setProviderKey(agent, null);
      if (genRef.current !== gen || keysGenRef.current !== keysGen) return;
      setKeysByAgent(mapKeys(res.keys ?? []));
      if (editingAgentRef.current === agent) {
        editingAgentRef.current = null;
        setKeyDraft('');
        setEditingAgent((cur) => (cur === agent ? null : cur));
      }
      refreshAgentModels(
        client,
        agent,
        gen,
        agent === 'native' ? (nativeConfig?.billingMode ?? 'api-key') : undefined,
      );
    } catch (err) {
      if (genRef.current !== gen || keysGenRef.current !== keysGen) return;
      setKeyErrors((prev) => ({
        ...prev,
        [agent]: (err as Error).message || 'Failed to remove API key',
      }));
    } finally {
      if (genRef.current === gen) {
        setSavingByAgent((prev) => ({ ...prev, [agent]: false }));
      }
    }
  };

  const updateNativeDraft = (patch: Partial<NativeDraft>) => {
    setNativeDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const saveNativeConfig = async () => {
    if (!config || !nativeDraft) return;
    let client: TillrClient;
    try {
      client = new TillrClient(config);
    } catch (err) {
      setNativeError((err as Error).message || 'Invalid config');
      return;
    }
    const gen = genRef.current;
    setNativeSaving(true);
    setNativeError(null);
    try {
      const body: UpdateNativeConfigRequest = {
        billingMode: nativeDraft.billingMode,
        baseUrl: nativeDraft.baseUrl.trim() || null,
        model: nativeDraft.model.trim() || null,
        localBaseUrl: nativeDraft.localBaseUrl.trim() || null,
        localModel: nativeDraft.localModel.trim() || null,
      };
      const saved = await client.updateNativeConfig(body);
      if (genRef.current !== gen) return;
      setNativeConfig(saved);
      setNativeDraft(draftFromNativeConfig(saved));
      refreshAgentModels(client, 'native', gen, saved.billingMode);
    } catch (err) {
      if (genRef.current !== gen) return;
      setNativeError((err as Error).message || 'Failed to save Native settings');
    } finally {
      if (genRef.current === gen) setNativeSaving(false);
    }
  };

  const agentsToRender = selectedAgent ? [selectedAgent] : [];

  return (
    <div data-testid="models-settings-card" className="space-y-3">
      {!selectedAgent &&
        (isConnected ? (
          <div className="flex justify-end px-1">
            <button
              type="button"
              onClick={() => setRefreshTick((t) => t + 1)}
              className="text-[11px] font-medium text-zinc-400 hover:text-[#f4f4f5] transition-colors"
            >
              Aggiorna
            </button>
          </div>
        ) : (
          <p className="text-xs text-zinc-500 px-1">
            Connect to your daemon to view live quota and available models.
          </p>
        ))}

      {!selectedAgent &&
        AGENT_ORDER.map((agent) => (
          <button
            key={agent}
            type="button"
            data-testid={`provider-row-${agent}`}
            onClick={() => selectAgent(agent)}
            className="w-full flex items-center justify-between gap-3 rounded-xl bg-surface-card hover:bg-[#222226] border border-white/[0.06] px-4 py-3.5 text-left active:scale-[0.99] transition-all"
          >
            <span className="flex items-center gap-3 min-w-0">
              <span className="w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.06] flex items-center justify-center shrink-0 text-zinc-200">
                <AgentIcon agent={agent} className="w-4 h-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-[#f4f4f5] truncate">
                  {AGENT_META[agent].label}
                </span>
                <span className="block text-xs text-zinc-400 truncate">
                  {AGENT_SUBSCRIPTION[agent]}
                </span>
              </span>
            </span>
            <span className="flex items-center gap-2 shrink-0">
              {modelsByAgent[agent]?.plan && (
                <span className="text-[10px] font-mono uppercase tracking-wide px-2 py-0.5 rounded-full bg-white/[0.06] text-zinc-300">
                  {modelsByAgent[agent]?.plan}
                </span>
              )}
              <ChevronRight className="w-4 h-4 text-zinc-500" />
            </span>
          </button>
        ))}

      {agentsToRender.map((agent) => {
        const meta = AGENT_META[agent];
        const subscription = AGENT_SUBSCRIPTION[agent];
        const state = modelsByAgent[agent];
        const agentQuota = agent === 'agy' ? quota?.agy : agent === 'claude' ? quota?.claude : null;
        const keyInfo = keysByAgent[agent];
        const isEditing = editingAgent === agent;
        const isSaving = Boolean(savingByAgent[agent]);
        const keyError = keyErrors[agent];
        const source = keyInfo?.source ?? 'none';
        const isNative = agent === 'native';
        const nativeControlsDisabled = !nativeDraft || nativeSaving;

        const keyStatusText =
          source === 'config'
            ? `API Key: ${keyInfo?.maskedKey ?? '••••'}`
            : source === 'env'
              ? `Env: ${keyInfo?.maskedKey ?? '••••'}`
              : isNative
                ? 'API key / Local'
                : 'Subscription / CLI';
        const keyHintText =
          source === 'config' || source === 'env'
            ? 'With an API key, usage is billed pay-as-you-go.'
            : isNative
              ? 'Without an API key the native loop will not start: save a key or switch to Local.'
              : keyInfo?.cliLogin === 'logged-in'
                ? 'Without an API key, uses the CLI login: subscription connected.'
                : keyInfo?.cliLogin === 'logged-out'
                  ? 'Without an API key, uses the CLI login: not connected, sign in from the CLI.'
                  : 'Without an API key, uses the CLI login / subscription.';

        return (
          <div
            key={agent}
            data-testid={`provider-card-${agent}`}
            className="rounded-xl bg-surface-card border border-white/[0.06] p-4 space-y-3"
          >
            <div className="flex items-start gap-3">
              <div
                className="w-9 h-9 rounded-lg bg-white/[0.05] border border-white/[0.06] flex items-center justify-center shrink-0 text-zinc-200"
              >
                <AgentIcon agent={agent} className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-[#f4f4f5] truncate">{meta.label}</h2>
                  {state?.plan && (
                    <span className="text-[10px] font-mono uppercase tracking-wide px-2 py-0.5 rounded-full bg-white/[0.06] text-zinc-300 shrink-0">
                      {state.plan}
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-400 truncate">{subscription}</p>
              </div>
            </div>

            {isConnected && agentQuota && <QuotaSummaryRow data={agentQuota} />}

            {isConnected && isNative && (
              <div
                data-testid="native-config-top"
                className="space-y-3 rounded-lg bg-[#0a0a0b] border border-white/[0.05] px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-zinc-500 uppercase tracking-wide">
                    Default billing
                  </span>
                  <div
                    role="group"
                    aria-label="Default billing"
                    className="inline-flex shrink-0 items-center p-0.5 rounded-full bg-surface-card border border-white/[0.08] whitespace-nowrap"
                  >
                    {(['api-key', 'local'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={nativeDraft?.billingMode === mode}
                        disabled={nativeControlsDisabled}
                        onClick={() => updateNativeDraft({ billingMode: mode })}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors disabled:opacity-50 ${
                          nativeDraft?.billingMode === mode
                            ? 'bg-accent/20 text-accent-soft ring-1 ring-accent/40'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {mode === 'local' ? 'Local' : 'API key'}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2 border-t border-white/[0.06] pt-2">
                  <p className="text-[11px] font-medium text-zinc-400">API key mode</p>
                  <label className="block space-y-1">
                    <span className="block text-[11px] text-zinc-500">Base URL</span>
                    <input
                      type="text"
                      aria-label="Native API base URL"
                      value={nativeDraft?.baseUrl ?? ''}
                      onChange={(e) => updateNativeDraft({ baseUrl: e.target.value })}
                      disabled={nativeControlsDisabled}
                      placeholder="https://api.openai.com/v1"
                      autoCapitalize="none"
                      autoCorrect="off"
                      className="w-full px-2.5 py-1.5 rounded-md bg-surface-card border border-white/[0.1] text-xs text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.25] disabled:opacity-50"
                    />
                  </label>
                </div>
              </div>
            )}

            {isConnected && (
              <div
                data-testid={`provider-key-section-${agent}`}
                className="space-y-2 rounded-lg bg-[#0a0a0b] border border-white/[0.05] px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-medium text-zinc-500 uppercase tracking-wide">
                        API Key
                      </span>
                      {keyInfo?.envVar && (
                        <span className="text-[10px] font-mono text-zinc-500 truncate">
                          {keyInfo.envVar}
                        </span>
                      )}
                    </div>
                    <p
                      data-testid={`provider-key-status-${agent}`}
                      className="text-xs font-mono text-zinc-300 truncate mt-0.5"
                    >
                      {keyStatusText}
                    </p>
                    <p
                      data-testid={`provider-key-hint-${agent}`}
                      className="text-[11px] text-zinc-500 leading-snug mt-0.5"
                    >
                      {keyHintText}
                    </p>
                  </div>

                  {!isEditing && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => openEditor(agent)}
                        disabled={isSaving}
                        className="text-[11px] px-2 py-1 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-zinc-200 transition-colors disabled:opacity-50"
                      >
                        {keyInfo?.configured ? 'Modifica' : 'Aggiungi API key'}
                      </button>
                      {source === 'config' && (
                        <button
                          type="button"
                          onClick={() => void removeKey(agent)}
                          disabled={isSaving}
                          className="text-[11px] px-2 py-1 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-300 transition-colors disabled:opacity-50"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {isEditing && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveKey(agent);
                    }}
                    className="flex flex-col sm:flex-row gap-2 pt-1"
                  >
                    <input
                      type="password"
                      value={keyDraft}
                      onChange={(e) => setKeyDraft(e.target.value)}
                      placeholder={keyInfo?.envVar ? `Paste ${keyInfo.envVar}` : 'Paste API key'}
                      aria-label={`${meta.label} API key`}
                      autoComplete="off"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md bg-surface-card border border-white/[0.1] text-xs font-mono text-[#f4f4f5] placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25]"
                    />
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="submit"
                        disabled={isSaving || !keyDraft.trim()}
                        className="text-[11px] font-medium px-2.5 py-1.5 rounded-md bg-accent/20 hover:bg-accent/30 text-accent-soft border border-accent/30 transition-colors disabled:opacity-50"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelEditor(agent)}
                        disabled={isSaving}
                        className="text-[11px] px-2.5 py-1.5 rounded-md bg-white/[0.06] hover:bg-white/[0.1] text-zinc-300 transition-colors disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {keyError && (
                  <p role="alert" className="text-[11px] text-red-400">
                    {keyError}
                  </p>
                )}
              </div>
            )}

            {isConnected && isNative && (
              <div
                data-testid="native-config-local"
                className="space-y-2 rounded-lg bg-[#0a0a0b] border border-white/[0.05] px-2.5 py-2"
              >
                <p className="text-[11px] font-medium text-zinc-400">Local mode</p>
                <label className="block space-y-1">
                  <span className="block text-[11px] text-zinc-500">Base URL</span>
                  <input
                    type="text"
                    aria-label="Native local base URL"
                    value={nativeDraft?.localBaseUrl ?? ''}
                    onChange={(e) => updateNativeDraft({ localBaseUrl: e.target.value })}
                    disabled={nativeControlsDisabled}
                    placeholder="http://localhost:11434/v1"
                    autoCapitalize="none"
                    autoCorrect="off"
                    className="w-full px-2.5 py-1.5 rounded-md bg-surface-card border border-white/[0.1] text-xs text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.25] disabled:opacity-50"
                  />
                </label>
              </div>
            )}

            <div data-testid={`models-section-${agent}`} className="space-y-1.5">
              <button
                type="button"
                aria-expanded={modelsOpen}
                onClick={() => setModelsOpen((open) => !open)}
                className="w-full flex items-center justify-between gap-2 text-[11px] font-medium text-zinc-500 uppercase tracking-wide hover:text-zinc-300 transition-colors"
              >
                <span>Models</span>
                {modelsOpen ? (
                  <ChevronDown className="w-4 h-4 shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 shrink-0" />
                )}
              </button>
              {modelsOpen && (
                <div className="space-y-2">
                  {isConnected && isNative && (
                    <div
                      data-testid="native-config-models"
                      className="space-y-2 rounded-lg bg-[#0a0a0b] border border-white/[0.05] px-2.5 py-2"
                    >
                      <label className="block space-y-1">
                        <span className="block text-[11px] text-zinc-500">Model (API key)</span>
                        <input
                          type="text"
                          aria-label="Native API model"
                          value={nativeDraft?.model ?? ''}
                          onChange={(e) => updateNativeDraft({ model: e.target.value })}
                          disabled={nativeControlsDisabled}
                          placeholder="gpt-4o"
                          autoCapitalize="none"
                          autoCorrect="off"
                          className="w-full px-2.5 py-1.5 rounded-md bg-surface-card border border-white/[0.1] text-xs text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.25] disabled:opacity-50"
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="block text-[11px] text-zinc-500">Model (Local)</span>
                        <input
                          type="text"
                          aria-label="Native local model"
                          value={nativeDraft?.localModel ?? ''}
                          onChange={(e) => updateNativeDraft({ localModel: e.target.value })}
                          disabled={nativeControlsDisabled}
                          placeholder="qwen2.5-coder"
                          autoCapitalize="none"
                          autoCorrect="off"
                          className="w-full px-2.5 py-1.5 rounded-md bg-surface-card border border-white/[0.1] text-xs text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.25] disabled:opacity-50"
                        />
                      </label>
                    </div>
                  )}
                  {!isConnected ? (
                    <p className="text-xs text-zinc-500">Offline</p>
                  ) : state?.loading ? (
                    <p className="text-xs text-zinc-500">Loading models...</p>
                  ) : state?.models && state.models.length > 0 ? (
                    <ul
                      data-testid={`models-list-${agent}`}
                      className="rounded-lg bg-[#0a0a0b] border border-white/[0.05] divide-y divide-white/[0.05]"
                    >
                      {state.models.map((model) => {
                        const selected = isNative && nativeDraft?.model === model.value;
                        return (
                          <li
                            key={model.value}
                            title={model.description || model.value}
                            aria-current={selected ? 'true' : undefined}
                            className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm text-zinc-200"
                          >
                            <span className="min-w-0 truncate">{model.label}</span>
                            {selected && (
                              <Check
                                aria-label="Selected"
                                className="w-4 h-4 text-accent shrink-0"
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="text-xs text-zinc-500">
                      {state?.error ? 'Unavailable offline' : 'No models available'}
                    </p>
                  )}
                </div>
              )}
            </div>

            {isConnected && isNative && (
              <div data-testid="native-config-footer" className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void saveNativeConfig()}
                    disabled={nativeControlsDisabled}
                    className="text-[11px] font-medium px-2.5 py-1.5 rounded-md bg-accent/20 hover:bg-accent/30 text-accent-soft border border-accent/30 transition-colors disabled:opacity-50"
                  >
                    Save
                  </button>
                </div>
                {nativeError && (
                  <p role="alert" className="text-[11px] text-red-400">
                    {nativeError}
                  </p>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
