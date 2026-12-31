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
import { ChevronDown, ChevronRight } from 'lucide-react';
import { AGENT_META, AGENT_ORDER, AGENT_SUBSCRIPTION } from '../agents';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { ChoiceList } from './ChoiceList';
import { AgentIcon } from './AgentIcon';
import { CARD_RADIUS, COMPACT_BUTTON, CONTROL, FIELD } from './shapes';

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
  if (pct === null) return 'text-dim';
  if (pct < 20) return 'text-danger';
  if (pct < 50) return 'text-warning';
  return 'text-success';
}

function quotaBarColor(pct: number | null): string {
  if (pct === null) return 'bg-accent-soft';
  if (pct < 20) return 'bg-danger';
  if (pct < 50) return 'bg-warning';
  return 'bg-success';
}

function pctLabel(pct: number | null): string {
  return pct === null ? '--' : `${Math.round(pct)}%`;
}

function QuotaBarRow({
  label,
  pct,
  resets,
}: {
  label: string;
  pct: number | null;
  resets?: string;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-muted">{label}</span>
          {resets && <span className="text-[11px] text-dim truncate">({resets})</span>}
        </div>
        <span className={`font-mono font-semibold shrink-0 ${quotaTextColor(pct)}`}>
          {pctLabel(pct)}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${label} quota remaining`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct)}
        className="h-1.5 w-full rounded-full bg-elevated overflow-hidden"
      >
        {pct !== null && pct > 0 && (
          <div
            className={`h-full rounded-full transition-all ${quotaBarColor(pct)}`}
            style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
          />
        )}
      </div>
    </div>
  );
}

function QuotaSummaryRow({ data }: { data: AgentQuota }) {
  const hasPrimary = data.fiveHourRemaining !== null || data.weeklyRemaining !== null;
  const hasSecondary = Boolean(
    data.secondary &&
      (data.secondary.fiveHourRemaining !== null || data.secondary.weeklyRemaining !== null),
  );

  if (!hasPrimary && !hasSecondary) {
    return data.error ? (
      <p className="text-xs text-dim border-t border-default pt-4">
        Quota unavailable
      </p>
    ) : null;
  }

  return (
    <div className="border-t border-default pt-4 space-y-3">
      {hasPrimary && (
        <div className="space-y-2.5">
          <QuotaBarRow label="5h" pct={data.fiveHourRemaining} resets={data.fiveHourResets} />
          <QuotaBarRow label="7d" pct={data.weeklyRemaining} resets={data.weeklyResets} />
        </div>
      )}
      {hasSecondary && data.secondary && (
        <div className="space-y-2.5 pt-1">
          <p className="text-[11px] font-medium uppercase tracking-wide text-dim">
            {data.secondary.label}
          </p>
          <QuotaBarRow
            label="5h"
            pct={data.secondary.fiveHourRemaining}
            resets={data.secondary.fiveHourResets}
          />
          <QuotaBarRow
            label="7d"
            pct={data.secondary.weeklyRemaining}
            resets={data.secondary.weeklyResets}
          />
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
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setRefreshTick((t) => t + 1)}
              className={`${COMPACT_BUTTON} border-default font-medium text-body hover:bg-elevated hover:text-primary`}
            >
              Refresh
            </button>
          </div>
        ) : (
          <p className="text-xs text-dim px-1">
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
            className={`w-full flex items-center justify-between gap-3 ${CARD_RADIUS} bg-surface hover:bg-elevated border border-default px-4 py-3.5 text-left active:scale-[0.99] transition-all`}
          >
            <span className="flex items-center gap-3 min-w-0">
              <span className="w-9 h-9 rounded-full bg-elevated border border-default flex items-center justify-center shrink-0 text-body">
                <AgentIcon agent={agent} className="w-4 h-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-primary truncate">
                  {AGENT_META[agent].label}
                </span>
                <span className="block text-xs text-muted truncate">
                  {AGENT_SUBSCRIPTION[agent]}
                  {modelsByAgent[agent]?.plan && (
                    <span className="text-dim"> · {modelsByAgent[agent]?.plan}</span>
                  )}
                </span>
              </span>
            </span>
            <ChevronRight className="w-4 h-4 text-dim shrink-0" />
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
            className="space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-full bg-elevated flex items-center justify-center shrink-0 text-body">
                <AgentIcon agent={agent} className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-primary truncate">{meta.label}</h2>
                <p className="text-xs text-muted truncate">
                  {subscription}
                  {state?.plan && <span className="text-dim"> · {state.plan}</span>}
                </p>
              </div>
            </div>

            {isConnected && agentQuota && <QuotaSummaryRow data={agentQuota} />}

            {isConnected && isNative && (
              <div
                data-testid="native-config-top"
                className="space-y-3 border-t border-default pt-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-dim uppercase tracking-wide">
                    Default billing
                  </span>
                  <div className="w-full">
                    <ChoiceList
                      label="Default billing"
                      value={nativeDraft?.billingMode}
                      disabled={nativeControlsDisabled}
                      onSelect={(mode) => updateNativeDraft({ billingMode: mode })}
                      options={[
                        { value: 'api-key', label: 'API key' },
                        { value: 'local', label: 'Local' },
                      ]}
                    />
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <p className="text-[11px] font-medium text-muted">API key mode</p>
                  <label className="block space-y-1">
                    <span className="block text-[11px] text-dim">Base URL</span>
                    <input
                      type="text"
                      aria-label="Native API base URL"
                      value={nativeDraft?.baseUrl ?? ''}
                      onChange={(e) => updateNativeDraft({ baseUrl: e.target.value })}
                      disabled={nativeControlsDisabled}
                      placeholder="https://api.openai.com/v1"
                      autoCapitalize="none"
                      autoCorrect="off"
                      className={`w-full ${FIELD}`}
                    />
                  </label>
                </div>
              </div>
            )}

            {isConnected && (
              <div
                data-testid={`provider-key-section-${agent}`}
                className="space-y-2 border-t border-default pt-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-dim uppercase tracking-wide">
                    API Key
                  </span>
                  {keyInfo?.envVar && (
                    <span className="text-[11px] font-mono text-dim truncate">
                      {keyInfo.envVar}
                    </span>
                  )}
                </div>

                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p
                      data-testid={`provider-key-status-${agent}`}
                      className="text-xs font-mono text-body truncate"
                    >
                      {keyStatusText}
                    </p>
                    <p
                      data-testid={`provider-key-hint-${agent}`}
                      className="text-xs text-dim leading-snug mt-0.5"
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
                        className={`${COMPACT_BUTTON} border-transparent bg-elevated hover:bg-accent-soft text-body`}
                      >
                        {keyInfo?.configured ? 'Edit' : 'Add API key'}
                      </button>
                      {source === 'config' && (
                        <button
                          type="button"
                          onClick={() => void removeKey(agent)}
                          disabled={isSaving}
                          className={`${COMPACT_BUTTON} border-transparent bg-danger/15 hover:bg-danger/25 text-danger`}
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
                      className={`flex-1 ${FIELD} font-mono`}
                    />
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="submit"
                        disabled={isSaving || !keyDraft.trim()}
                        className={`${CONTROL} px-3 text-xs font-medium bg-accent hover:bg-accent-hover text-on-accent transition-colors disabled:opacity-50`}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelEditor(agent)}
                        disabled={isSaving}
                        className={`${CONTROL} px-3 text-xs bg-elevated hover:bg-accent-soft text-body transition-colors disabled:opacity-50`}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {keyError && (
                  <p role="alert" className="text-xs text-danger">
                    {keyError}
                  </p>
                )}
              </div>
            )}

            {isConnected && isNative && (
              <div
                data-testid="native-config-local"
                className="space-y-2 border-t border-default pt-4"
              >
                <p className="text-[11px] font-medium text-muted">Local mode</p>
                <label className="block space-y-1">
                  <span className="block text-[11px] text-dim">Base URL</span>
                  <input
                    type="text"
                    aria-label="Native local base URL"
                    value={nativeDraft?.localBaseUrl ?? ''}
                    onChange={(e) => updateNativeDraft({ localBaseUrl: e.target.value })}
                    disabled={nativeControlsDisabled}
                    placeholder="http://localhost:11434/v1"
                    autoCapitalize="none"
                    autoCorrect="off"
                    className={`w-full ${FIELD}`}
                  />
                </label>
              </div>
            )}

            <div
              data-testid={`models-section-${agent}`}
              className="space-y-2 border-t border-default pt-4"
            >
              <button
                type="button"
                aria-expanded={modelsOpen}
                onClick={() => setModelsOpen((open) => !open)}
                className="w-full flex items-center justify-between gap-2 text-[11px] font-medium text-dim uppercase tracking-wide hover:text-body transition-colors"
              >
                <span>Models</span>
                {modelsOpen ? (
                  <ChevronDown className="w-4 h-4 shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 shrink-0" />
                )}
              </button>
              {modelsOpen && (
                <div className="space-y-3">
                  {isConnected && isNative && (
                    <div data-testid="native-config-models" className="space-y-2">
                      <label className="block space-y-1">
                        <span className="block text-[11px] text-dim">Model (API key)</span>
                        <input
                          type="text"
                          aria-label="Native API model"
                          value={nativeDraft?.model ?? ''}
                          onChange={(e) => updateNativeDraft({ model: e.target.value })}
                          disabled={nativeControlsDisabled}
                          placeholder="gpt-4o"
                          autoCapitalize="none"
                          autoCorrect="off"
                          className={`w-full ${FIELD}`}
                        />
                      </label>
                      <label className="block space-y-1">
                        <span className="block text-[11px] text-dim">Model (Local)</span>
                        <input
                          type="text"
                          aria-label="Native local model"
                          value={nativeDraft?.localModel ?? ''}
                          onChange={(e) => updateNativeDraft({ localModel: e.target.value })}
                          disabled={nativeControlsDisabled}
                          placeholder="qwen2.5-coder"
                          autoCapitalize="none"
                          autoCorrect="off"
                          className={`w-full ${FIELD}`}
                        />
                      </label>
                    </div>
                  )}
                  {!isConnected ? (
                    <p className="text-xs text-dim">Offline</p>
                  ) : state?.loading ? (
                    <p className="text-xs text-dim">Loading models...</p>
                  ) : state?.models && state.models.length > 0 ? (
                    <div
                      data-testid={`models-list-${agent}`}
                      className="flex flex-wrap items-center gap-y-1 text-xs leading-relaxed"
                    >
                      {state.models.map((model, idx) => {
                        const activeModel =
                          nativeDraft?.billingMode === 'local'
                            ? nativeDraft.localModel
                            : nativeDraft?.model;
                        const selected = isNative && activeModel === model.value;
                        return (
                          <span key={model.value} className="inline-flex items-center">
                            {idx > 0 && (
                              <span aria-hidden="true" className="text-dim mx-1.5">
                                ·
                              </span>
                            )}
                            <span
                              title={model.description || model.value}
                              aria-current={selected ? 'true' : undefined}
                              className={selected ? 'text-primary font-medium' : 'text-muted'}
                            >
                              {model.label}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-dim">
                      {state?.error ? 'Unavailable offline' : 'No models available'}
                    </p>
                  )}
                </div>
              )}
            </div>

            {isConnected && isNative && (
              <div
                data-testid="native-config-footer"
                className="space-y-2 border-t border-default pt-3"
              >
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void saveNativeConfig()}
                    disabled={nativeControlsDisabled}
                    className={`${COMPACT_BUTTON} border-transparent font-medium bg-accent hover:bg-accent-hover text-on-accent`}
                  >
                    Save
                  </button>
                </div>
                {nativeError && (
                  <p role="alert" className="text-xs text-danger">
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
