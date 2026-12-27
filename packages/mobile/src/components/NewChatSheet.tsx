import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  NativeBillingMode,
  NativeConfigInfo,
  ProviderKeysResponse,
  ConversationSummary,
  ProjectInfo,
  QuotaResponse,
  ToggleExtensionRequest,
} from '@tillr/shared';
import { cycleEffort, effortsFor } from '../effort';
import { X, FolderPlus, Check, ChevronLeft, ChevronDown, Clock } from 'lucide-react';
import { ProjectFolderList } from './ProjectFolderList';
import { AgentIcon } from './AgentIcon';
import { AGENT_ORDER, agentMeta } from '../agents';
import {
  NATIVE_MODELS_UNAVAILABLE,
  NATIVE_NO_KEY_WARNING,
  nativeBillingLabel,
  useNativeBilling,
  withoutNativeModelCache,
} from '../nativeBilling';
import { derivePreset, OptionsContent, type McpMode } from './OptionsSheet';
import type { ScheduleFormInitial } from './ScheduleFormSheet';
import { getDepletedQuota, quotaBucketForAgent } from '../schedules/scheduleFormat';

interface NewChatSheetProps {
  projects: ProjectInfo[];
  /** Neutral folder preselected when available. */
  generalDir?: string;
  /** Used to list recently used projects first. */
  conversations?: ConversationSummary[];
  onTogglePin?: (path: string, pinned: boolean) => Promise<void>;
  onClose: () => void;
  onCreate: (req: CreateSessionRequest) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
  onListModels?: (
    agent: AgentType,
    opts?: { billingMode?: NativeBillingMode },
  ) => Promise<ModelsResponse>;
  onGetNativeConfig?: () => Promise<NativeConfigInfo>;
  onGetProviderKeys?: () => Promise<ProviderKeysResponse>;
  onGetExtensions?: (agent: AgentType) => Promise<ExtensionsResponse>;
  onToggleExtension?: (req: ToggleExtensionRequest) => Promise<ExtensionsResponse>;
  quota?: QuotaResponse | null;
  onScheduleDraft?: (prefill: ScheduleFormInitial) => void;
}

export function NewChatSheet({
  projects,
  generalDir,
  conversations,
  onTogglePin,
  onClose,
  onCreate,
  onCreateProject,
  onListModels,
  onGetNativeConfig,
  onGetProviderKeys,
  onGetExtensions,
  onToggleExtension,
  quota = null,
  onScheduleDraft,
}: NewChatSheetProps) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(defaultCwd);
  const [folderQuery, setFolderQuery] = useState('');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [selectedModels, setSelectedModels] = useState<Partial<Record<AgentType, string>>>({});
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelsResponse>>({});
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [effort, setEffort] = useState<EffortLevel | undefined>(undefined);
  const [disableSkills, setDisableSkills] = useState(false);
  const [safeMode, setSafeMode] = useState(false);
  const [worktree, setWorktree] = useState(false);
  // Never remembered: Chrome uses the user's browser logins, so each new chat starts with it off.
  const [chrome, setChrome] = useState(false);
  const [mcpMode, setMcpMode] = useState<McpMode>('default');
  const [customMcps, setCustomMcps] = useState<string[]>([]);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [loadingExt, setLoadingExt] = useState(false);
  const [togglingExtId, setTogglingExtId] = useState<string | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const {
    billingMode: nativeBillingMode,
    selectBillingMode,
    config: nativeConfig,
    blocked: nativeBlocked,
  } = useNativeBilling({ agent, onGetNativeConfig, onGetProviderKeys });
  const modelCacheKey = agent === 'native' ? `native:${nativeBillingMode}` : agent;

  useEffect(() => {
    if (!cwd && defaultCwd) setCwd(defaultCwd);
  }, [cwd, defaultCwd]);

  useEffect(() => {
    if (!showModelPicker || !onListModels || modelsByAgent[modelCacheKey]) return;
    let cancelled = false;
    setLoadingModels(true);
    setModelsError(null);
    const request =
      agent === 'native'
        ? onListModels(agent, { billingMode: nativeBillingMode })
        : onListModels(agent);
    request
      .then((res) => {
        if (!cancelled) {
          setModelsByAgent((prev) => ({ ...prev, [modelCacheKey]: res }));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setModelsError(
            agent === 'native'
              ? NATIVE_MODELS_UNAVAILABLE
              : (err as Error).message || 'Failed to load models',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showModelPicker, agent, modelCacheKey, nativeBillingMode, onListModels, modelsByAgent]);

  useEffect(() => {
    if (!onGetExtensions) return;
    let cancelled = false;
    setLoadingExt(true);
    setExtError(null);
    onGetExtensions(agent)
      .then((res) => {
        if (!cancelled) setExtensions(res);
      })
      .catch((err) => {
        if (!cancelled) setExtError((err as Error).message || 'Failed to load extensions');
      })
      .finally(() => {
        if (!cancelled) setLoadingExt(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agent, onGetExtensions]);

  const applyPreset = (next: 'full' | 'lite') => {
    if (next === 'full') {
      setEffort(undefined);
      setDisableSkills(false);
      setSafeMode(false);
      setMcpMode('default');
    } else {
      setEffort(agent === 'opencode' || agent === 'copilot' || agent === 'native' ? undefined : 'low');
      setDisableSkills(true);
      setSafeMode(false);
      setMcpMode('none');
    }
  };

  const handleToggleGlobalExt = async (kind: 'mcp' | 'plugin', id: string, enabled: boolean) => {
    if (!onToggleExtension || togglingExtId) return;
    setTogglingExtId(`${kind}:${id}`);
    setExtError(null);
    try {
      const updated = await onToggleExtension({ agent, kind, id, enabled });
      setExtensions(updated);
    } catch (err) {
      setExtError((err as Error).message || 'Failed to update extension');
    } finally {
      setTogglingExtId(null);
    }
  };

  const activeExtensions = extensions?.agent === agent ? extensions : null;

  const toggleCustomMcp = (id: string) => {
    const base =
      mcpMode === 'custom'
        ? customMcps
        : mcpMode === 'default'
          ? (activeExtensions?.mcps.filter((m) => m.enabled).map((m) => m.id) ?? [])
          : [];
    const next = base.includes(id)
      ? base.filter((item) => item !== id)
      : [...base, id].sort();
    setMcpMode('custom');
    setCustomMcps(next);
  };

  const handleCreateFolder = async (nameToCreate: string) => {
    if (!onCreateProject || !nameToCreate.trim() || creatingFolder) return;
    setCreatingFolder(true);
    setFolderError(null);
    try {
      const created = await onCreateProject(nameToCreate.trim());
      setCwd(created.path);
      setFolderQuery('');
      setNewFolderName('');
      setShowCreateInput(false);
    } catch (err) {
      setFolderError((err as Error).message || 'Failed to create folder');
    } finally {
      setCreatingFolder(false);
    }
  };

  const selectedModel = selectedModels[agent];
  const agentModels = modelsByAgent[modelCacheKey];
  const selectedModelLabel = selectedModel
    ? (agentModels?.models.find((m) => m.value === selectedModel)?.label ?? selectedModel)
    : 'Default model (auto)';
  // OpenCode, Copilot and Native have no effort levels.
  const efforts =
    agent === 'opencode' || agent === 'copilot' || agent === 'native'
      ? []
      : effortsFor(agentModels?.models, selectedModel);
  const nativeDefaultModel =
    nativeBillingMode === 'local' ? nativeConfig?.localModel : nativeConfig?.model;
  const handleBillingModeChange = (next: NativeBillingMode) => {
    if (next === nativeBillingMode) return;
    selectBillingMode(next);
    setSelectedModels((prev) => ({ ...prev, native: undefined }));
    setModelsByAgent(withoutNativeModelCache);
    setModelsError(null);
  };
  const activeEffort = effort && efforts.includes(effort) ? effort : undefined;
  const preset = derivePreset({
    agent,
    effort: activeEffort,
    disableSkills,
    safeMode,
    mcpMode,
  });
  const modelGroups = [...new Set(agentModels?.models.map((m) => m.group))];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (nativeBlocked) return;
    const targetCwd = cwd.trim() || defaultCwd;
    if (!targetCwd) return;
    const req: CreateSessionRequest = {
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    };
    if (agent === 'native') req.billingMode = nativeBillingMode;
    if (selectedModel) req.model = selectedModel;
    if (activeEffort) req.effort = activeEffort;
    if (disableSkills) req.disableSkills = true;
    if (agent !== 'opencode' && safeMode) req.safeMode = true;
    if (worktree) req.worktree = true;
    if (agent === 'claude' && chrome) req.chrome = true;
    if (mcpMode === 'none') {
      req.enabledMcps = [];
    } else if (mcpMode === 'custom') {
      req.enabledMcps = [...customMcps].sort();
    }
    onCreate(req);
    setChrome(false);
  };

  return (
    <div
      role="dialog"
      aria-label="New Agent Session"
      className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
    >
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto rounded-t-2xl bg-[#17171a] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-4 shadow-2xl">
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {showModelPicker && (
              <button
                type="button"
                onClick={() => {
                  setShowModelPicker(false);
                }}
                aria-label="Back to session options"
                className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
            <h2 className="text-lg font-semibold text-[#f4f4f5]">
              {showModelPicker ? `Select Model (${agent})` : 'New Agent Session'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-9 h-9 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {showModelPicker ? (
          <div className="space-y-3">
            {modelsError && <p className="text-xs text-red-400">{modelsError}</p>}

            <button
              type="button"
              onClick={() => {
                setSelectedModels((prev) => ({ ...prev, [agent]: undefined }));
                setShowModelPicker(false);
              }}
              className={`w-full flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left border transition-colors ${
                !selectedModel
                  ? 'bg-white/[0.1] border-white/[0.2] text-[#f4f4f5]'
                  : 'bg-[#0a0a0b] border-white/[0.06] text-zinc-300 hover:bg-white/[0.03]'
              }`}
            >
              <div className="min-w-0">
                <p className="text-sm font-medium">Default model (auto)</p>
                <p className="text-xs text-zinc-500">
                  {agent === 'native' && nativeDefaultModel
                    ? `Use the default model (${nativeDefaultModel})`
                    : "Use the agent's default model"}
                </p>
              </div>
              {!selectedModel && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
            </button>

            {loadingModels && !agentModels ? (
              <p className="text-xs text-zinc-500 text-center py-4">Loading models...</p>
            ) : agentModels ? (
              <div className="space-y-3 max-h-[52vh] overflow-y-auto pr-0.5">
                {modelGroups.map((group) => (
                  <div key={group} className="space-y-1.5">
                    {group && (
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 px-1">
                        {group}
                      </p>
                    )}
                    <div className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
                      {agentModels.models
                        .filter((m) => m.group === group)
                        .map((opt) => {
                          const isSelected = selectedModel === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => {
                                setSelectedModels((prev) => ({ ...prev, [agent]: opt.value }));
                                setShowModelPicker(false);
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors ${
                                isSelected
                                  ? 'bg-white/[0.1] text-[#f4f4f5]'
                                  : 'text-zinc-300 hover:bg-white/[0.03]'
                              }`}
                            >
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">{opt.label}</p>
                                {opt.description && (
                                  <p className="text-xs text-zinc-500 line-clamp-2">
                                    {opt.description}
                                  </p>
                                )}
                              </div>
                              {isSelected && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
                            </button>
                          );
                        })}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-2">Agent</label>
            <div className="grid grid-cols-3 gap-2">
              {AGENT_ORDER.map((a) => (
                <button
                  key={a}
                  type="button"
                  aria-label={a}
                  title={agentMeta(a).label}
                  onClick={() => setAgent(a)}
                  className={`flex items-center justify-center gap-1.5 rounded-xl py-3 text-xs font-medium border transition-colors ${
                    agent === a
                      ? agentMeta(a).buttonActive
                      : 'bg-[#0a0a0b] border-white/[0.08] text-zinc-400'
                  }`}
                >
                  <AgentIcon agent={a} className="w-4 h-4 shrink-0" />
                  <span className="truncate">{agentMeta(a).label}</span>
                </button>
              ))}
            </div>
          </div>

          {agent === 'native' && (
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-2">Billing</label>
              <div
                role="group"
                aria-label="Billing"
                className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#0a0a0b] border border-white/[0.08] whitespace-nowrap"
              >
                {(['api-key', 'local'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={nativeBillingMode === mode}
                    onClick={() => handleBillingModeChange(mode)}
                    className={`rounded-lg px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors ${
                      nativeBillingMode === mode
                        ? 'bg-accent/20 text-accent-soft ring-1 ring-accent/40'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {nativeBillingLabel(mode)}
                  </button>
                ))}
              </div>
              {nativeBlocked && (
                <p role="alert" className="mt-1.5 text-[11px] text-amber-300">
                  ⚠ {NATIVE_NO_KEY_WARNING}
                </p>
              )}
            </div>
          )}

          {onListModels && (
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-2">Model</label>
              <button
                type="button"
                aria-label={`Model: ${selectedModelLabel}`}
                onClick={() => setShowModelPicker(true)}
                className={`w-full flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-sm border transition-colors ${
                  selectedModel
                    ? 'bg-[#0a0a0b] border-white/[0.08] text-[#f4f4f5]'
                    : 'bg-[#0a0a0b] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
                }`}
              >
                <span className="truncate font-medium">{selectedModelLabel}</span>
                <ChevronDown className="w-4 h-4 shrink-0 text-zinc-500" />
              </button>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-zinc-400">Project Folder</label>
              {onCreateProject && (
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateInput((v) => !v);
                    setFolderError(null);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-zinc-200 hover:text-white"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  <span>{showCreateInput ? 'Cancel' : 'New folder'}</span>
                </button>
              )}
            </div>

            {showCreateInput && onCreateProject && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="my-new-project"
                  autoCapitalize="none"
                  autoCorrect="off"
                  className="flex-1 rounded-xl bg-[#0a0a0b] border border-white/[0.2] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={creatingFolder || !newFolderName.trim()}
                  onClick={() => handleCreateFolder(newFolderName)}
                  className="rounded-xl bg-zinc-100 hover:bg-white disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-[#0a0a0b] shrink-0"
                >
                  {creatingFolder ? '...' : 'Create'}
                </button>
              </div>
            )}

            {folderError && <p className="text-xs text-red-400">{folderError}</p>}

            <ProjectFolderList
              projects={projects}
              generalDir={generalDir}
              conversations={conversations}
              onTogglePin={onTogglePin}
              cwd={cwd}
              query={folderQuery}
              onQueryChange={setFolderQuery}
              onSelect={setCwd}
              onCreateFolder={onCreateProject ? handleCreateFolder : undefined}
              creatingFolder={creatingFolder}
              listClassName="max-h-44 rounded-xl"
            />
          </div>

          <OptionsContent
            mode="new"
            agent={agent}
            preset={preset}
            onApplyPreset={applyPreset}
            effort={activeEffort}
            efforts={efforts}
            onCycleEffort={() => setEffort(cycleEffort(activeEffort, efforts))}
            disableSkills={disableSkills}
            onToggleSkills={() => setDisableSkills((v) => !v)}
            safeMode={safeMode}
            onToggleSafeMode={() => setSafeMode((v) => !v)}
            worktree={worktree}
            onToggleWorktree={() => setWorktree((v) => !v)}
            chrome={chrome}
            onToggleChrome={() => setChrome((v) => !v)}
            permissionMode={permissionMode}
            onSelectPermissionMode={setPermissionMode}
            mcpMode={mcpMode}
            selectedMcps={customMcps}
            onSelectMcpMode={(next) => setMcpMode(next)}
            onToggleMcp={toggleCustomMcp}
            hasExtensions={Boolean(onGetExtensions)}
            extensions={activeExtensions}
            loadingExtensions={loadingExt}
            extensionsError={extError}
            togglingExtId={togglingExtId}
            onToggleGlobalExtension={
              onToggleExtension
                ? (kind, id, enabled) => void handleToggleGlobalExt(kind, id, enabled)
                : undefined
            }
          />

          {agent === 'agy' && (
            <p className="text-xs text-zinc-500">
              Runs with <code className="text-zinc-300">--sandbox --dangerously-skip-permissions</code>
            </p>
          )}

          {onScheduleDraft && (() => {
            const depleted = getDepletedQuota(agent, quota, selectedModel);
            const openSchedule = (useQuotaReset: boolean) => {
              onScheduleDraft({
                trigger: useQuotaReset
                  ? {
                      kind: 'quota_ready',
                      bucket: depleted?.bucket ?? quotaBucketForAgent(agent, selectedModel),
                      minFiveHourPct: 20,
                      requireWeeklyAvailable: true,
                      waitForReset: true,
                    }
                  : { kind: 'at', runAt: new Date(Date.now() + 30 * 60_000).toISOString() },
                action: {
                  kind: 'new_session',
                  cwd: cwd.trim() || defaultCwd,
                  agent,
                  prompt: '',
                  permissionMode,
                  ...(selectedModel ? { model: selectedModel } : {}),
                  ...(activeEffort ? { effort: activeEffort } : {}),
                },
              });
              onClose();
            };
            return (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => openSchedule(false)}
                  className="min-h-10 inline-flex items-center gap-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] px-3 text-xs font-medium text-zinc-200 transition-colors"
                >
                  <Clock className="w-3.5 h-3.5" />
                  Schedule chat
                </button>
                {depleted && (
                  <button
                    type="button"
                    onClick={() => openSchedule(true)}
                    className="min-h-10 inline-flex items-center gap-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 px-3 text-xs font-medium text-amber-200 transition-colors"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    {depleted.label}
                  </button>
                )}
              </div>
            );
          })()}

          <button
            type="submit"
            disabled={nativeBlocked}
            className="w-full rounded-xl bg-zinc-100 hover:bg-white active:scale-[0.99] disabled:opacity-50 py-3.5 text-sm font-semibold text-[#0a0a0b] transition-all"
          >
            Start Chat
          </button>
        </form>
        )}
      </div>
    </div>
  );
}
