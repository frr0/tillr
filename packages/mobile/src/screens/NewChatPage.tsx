import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  EffortLevel,
  ExtensionsResponse,
  ImageAttachment,
  ModelsResponse,
  NativeBillingMode,
  NativeConfigInfo,
  ProviderKeysResponse,
  ConversationSummary,
  ProjectInfo,
  QuotaResponse,
  ToggleExtensionRequest,
  SessionSupervisorSettings,
} from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import {
  Check,
  ChevronDown,
  Folder,
  FolderPlus,
  MoreVertical,
  RefreshCw,
  Settings,
  SlidersHorizontal,
} from 'lucide-react';
import type { SettingsSection } from './SetupScreen';
import { cycleEffort, effortsFor } from '../effort';
import { EffortChip } from '../components/EffortChip';
import { OptionsChip } from '../components/OptionsChip';
import { BottomSheet } from '../components/BottomSheet';
import { SlashHelpSheet } from '../components/SlashHelpSheet';
import { filterSlashCommands, type TillrAction, type SlashEntry } from '../slashCommands';
import {
  derivePreset,
  OptionsSheet,
  type McpMode,
} from '../components/OptionsSheet';
import {
  DEFAULT_SUPERVISOR,
  enabledCommands,
  SupervisorSection,
  useProjectVerify,
  type VerifyApi,
} from '../components/SupervisorOptions';
import { ProjectFolderList } from '../components/ProjectFolderList';
import { AgentIcon } from '../components/AgentIcon';
import { AGENT_ORDER, agentMeta, agentSubscription } from '../agents';
import {
  NATIVE_MODELS_UNAVAILABLE,
  NATIVE_NO_KEY_WARNING,
  nativeBillingLabel,
  useNativeBilling,
  withoutNativeModelCache,
} from '../nativeBilling';
import { Composer } from '../components/Composer';
import type { VoiceApi } from '../voice/useVoiceDictation';
import type { ScheduleFormInitial } from '../components/ScheduleFormSheet';
import {
  buildQuickScheduleTrigger,
  getDepletedQuota,
  quotaBucketForAgent,
} from '../schedules/scheduleFormat';
import { TillrWordmark } from '../components/TillrLogo';
import {
  ChatQuotaSummary,
  hasChatQuota,
  QuotaDetailsSheet,
} from '../components/QuotaStrip';

const CHIP =
  'rounded-full h-9 inline-flex items-center gap-1 px-2 text-xs font-medium transition-colors';

type NewChatSheet =
  | 'folder'
  | 'provider'
  | 'model'
  | 'options'
  | 'commands'
  | 'menu'
  | 'usage-agy'
  | 'usage-claude';

function shortenPath(p: string): string {
  return p.replace(/^\/home\/[^/]+/, '~');
}

function folderNameFromPath(p: string): string {
  if (!p) return 'Select folder';
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export interface NewChatPageProps {
  projects: ProjectInfo[];
  /** Neutral folder preselected when available. */
  generalDir?: string;
  /** Used to list recently used projects first. */
  conversations?: ConversationSummary[];
  onTogglePin?: (path: string, pinned: boolean) => Promise<void>;
  quota?: QuotaResponse | null;
  unreadCount?: number;
  loading: boolean;
  creating?: boolean;
  error?: string | null;
  onOpenDrawer: () => void;
  onNewChat?: () => void;
  onRefresh: () => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onStartChat: (
    req: CreateSessionRequest,
    initialPrompt?: string,
    initialImages?: ImageAttachment[],
  ) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
  onListModels?: (
    agent: AgentType,
    opts?: { billingMode?: NativeBillingMode },
  ) => Promise<ModelsResponse>;
  onGetNativeConfig?: () => Promise<NativeConfigInfo>;
  onGetProviderKeys?: () => Promise<ProviderKeysResponse>;
  onGetExtensions?: (agent: AgentType) => Promise<ExtensionsResponse>;
  onToggleExtension?: (req: ToggleExtensionRequest) => Promise<ExtensionsResponse>;
  /** Project verification config API; the supervisor section is hidden without it. */
  verifyApi?: VerifyApi;
  /** Opens the schedule form pre-filled from the current composer draft / settings. */
  onScheduleDraft?: (prefill: ScheduleFormInitial) => void;
  /** Enables voice dictation in the composer. */
  voiceApi?: VoiceApi;
}

export function NewChatPage({
  projects,
  generalDir,
  conversations,
  onTogglePin,
  quota = null,
  unreadCount = 0,
  loading,
  creating = false,
  error,
  onOpenDrawer,
  onNewChat,
  onRefresh,
  onOpenSettings,
  onStartChat,
  onCreateProject,
  onListModels,
  onGetNativeConfig,
  onGetProviderKeys,
  onGetExtensions,
  onToggleExtension,
  verifyApi,
  onScheduleDraft,
  voiceApi,
}: NewChatPageProps) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(defaultCwd);
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [selectedModels, setSelectedModels] = useState<Partial<Record<AgentType, string>>>({});
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelsResponse>>({});
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const {
    billingMode: nativeBillingMode,
    selectBillingMode,
    config: nativeConfig,
    blocked: nativeBlocked,
  } = useNativeBilling({ agent, onGetNativeConfig, onGetProviderKeys });
  const modelCacheKey = agent === 'native' ? `native:${nativeBillingMode}` : agent;

  const [effort, setEffort] = useState<EffortLevel | undefined>(undefined);
  const [disableSkills, setDisableSkills] = useState(false);
  const [safeMode, setSafeMode] = useState(false);
  const [worktree, setWorktree] = useState(false);
  // Never remembered: Chrome uses the user's browser logins, so each new chat starts with it off.
  const [chrome, setChrome] = useState(false);
  const [mcpMode, setMcpMode] = useState<McpMode>('default');
  const [customMcps, setCustomMcps] = useState<string[]>([]);
  // Supervisor fields the user changed. Untouched, the request omits `supervisor`
  // and the daemon applies the project default (defaultEnabled, 3 retries, 15%).
  const [supervisorOverrides, setSupervisorOverrides] = useState<Partial<SessionSupervisorSettings>>({});

  const [activeSheet, setActiveSheet] = useState<NewChatSheet | null>(null);
  const verifyCwd = cwd.trim() || defaultCwd;
  const {
    verify,
    error: verifyError,
    loading: verifyLoading,
    setVerify,
    reload: reloadVerify,
  } = useProjectVerify(verifyApi, verifyCwd || undefined, true);
  const hasChecks = enabledCommands(verify).length > 0;
  const supervisorValue: SessionSupervisorSettings = {
    ...DEFAULT_SUPERVISOR,
    enabled: hasChecks && (verify?.defaultEnabled ?? false),
    ...supervisorOverrides,
  };
  useEffect(() => {
    // Overrides belong to one project's checks.
    setSupervisorOverrides({});
  }, [verifyCwd]);
  const [composerResetSeq, setComposerResetSeq] = useState(0);
  const [draftInsert, setDraftInsert] = useState<{ text: string; seq: number } | null>(null);
  const [folderQuery, setFolderQuery] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [loadingExt, setLoadingExt] = useState(false);
  const [togglingExtId, setTogglingExtId] = useState<string | null>(null);
  const [extError, setExtError] = useState<string | null>(null);

  useEffect(() => {
    if (!cwd && defaultCwd) setCwd(defaultCwd);
  }, [cwd, defaultCwd]);

  useEffect(() => {
    if (activeSheet !== 'model' || !onListModels || modelsByAgent[modelCacheKey]) return;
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
  }, [activeSheet, agent, modelCacheKey, nativeBillingMode, onListModels, modelsByAgent]);

  useEffect(() => {
    if (activeSheet !== 'options' || !onGetExtensions) return;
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
  }, [activeSheet, agent, onGetExtensions]);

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
      setActiveSheet((cur) => (cur === 'folder' ? null : cur));
    } catch (err) {
      setFolderError((err as Error).message || 'Failed to create folder');
    } finally {
      setCreatingFolder(false);
    }
  };

  const buildRequest = (): CreateSessionRequest | null => {
    const targetCwd = cwd.trim() || defaultCwd;
    if (!targetCwd) return null;
    const req: CreateSessionRequest = {
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    };
    if (agent === 'native') req.billingMode = nativeBillingMode;
    const selectedModel = selectedModels[agent];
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
    if (verifyApi && Object.keys(supervisorOverrides).length > 0) {
      req.supervisor = { ...supervisorValue, enabled: supervisorValue.enabled && hasChecks };
    }
    return req;
  };

  const handleSend = (text: string, images?: ImageAttachment[]) => {
    if (nativeBlocked) return;
    const req = buildRequest();
    if (!req) return;
    onStartChat(req, text, images);
    setChrome(false);
  };

  const handleBillingModeChange = (next: NativeBillingMode) => {
    if (next === nativeBillingMode) return;
    selectBillingMode(next);
    setSelectedModels((prev) => ({ ...prev, native: undefined }));
    setModelsByAgent(withoutNativeModelCache);
    setModelsError(null);
  };

  const openFolderSheet = () => {
    setFolderQuery('');
    setShowCreateInput(false);
    setFolderError(null);
    setActiveSheet('folder');
  };

  const [showHelp, setShowHelp] = useState(false);
  const handleSlashSelect = (entry: SlashEntry) => {
    if (creating) return;
    if (entry.kind === 'agent') {
      // Agent quick commands need a running session: insert them into the draft instead.
      handleSelectCommand(entry.command);
      return;
    }
    const actions: Partial<Record<TillrAction, () => void>> = {
      help: () => setShowHelp(true),
      model: () => setActiveSheet('model'),
      sub: () => setActiveSheet('provider'),
      options: () => setActiveSheet('options'),
      extensions: () => onOpenSettings('extensions'),
      new: () => {
        setComposerResetSeq((n) => n + 1);
        setDraftInsert(null);
        setActiveSheet(null);
        onNewChat?.();
      },
      'new-in': openFolderSheet,
      chats: onOpenDrawer,
      quota: () =>
        setActiveSheet(
          quotaEntries.length === 1
            ? quotaEntries[0].agent === 'agy'
              ? 'usage-agy'
              : 'usage-claude'
            : 'menu',
        ),
      settings: () => onOpenSettings(),
      system: () => onOpenSettings(),
    };
    actions[entry.action]?.();
  };

  const handleSelectCommand = (command: string) => {
    if (creating) return;
    setDraftInsert((prev) => ({ text: command, seq: (prev?.seq ?? 0) + 1 }));
  };

  const selectedModel = selectedModels[agent];
  const agentModels = modelsByAgent[modelCacheKey];
  const selectedModelLabel = selectedModel
    ? (agentModels?.models.find((m) => m.value === selectedModel)?.label ?? selectedModel)
    : DEFAULT_MODEL_TITLE;
  // OpenCode, Copilot and Native have no effort levels.
  const efforts =
    agent === 'opencode' || agent === 'copilot' || agent === 'native'
      ? []
      : effortsFor(agentModels?.models, selectedModel);
  const nativeDefaultModel =
    nativeBillingMode === 'local' ? nativeConfig?.localModel : nativeConfig?.model;
  const activeEffort = effort && efforts.includes(effort) ? effort : undefined;
  const preset = derivePreset({
    agent,
    effort: activeEffort,
    disableSkills,
    safeMode,
    mcpMode,
  });
  const shownModels = visibleModels(agentModels, selectedModel);
  const modelGroups = [...new Set(shownModels.map((m) => m.group))];
  const quotaEntries = (['agy', 'claude'] as const)
    .map((a) => ({ agent: a, data: quota?.[a] ?? null }))
    .filter((entry): entry is { agent: 'agy' | 'claude'; data: NonNullable<QuotaResponse['agy']> } =>
      hasChatQuota(entry.agent, entry.data),
    );

  const depletedQuota = getDepletedQuota(agent, quota, selectedModel);

  const buildSchedulePrefill = (draft: string, useQuotaReset: boolean): ScheduleFormInitial => ({
    trigger: buildQuickScheduleTrigger({
      quotaReset: useQuotaReset,
      bucket: depletedQuota?.bucket ?? quotaBucketForAgent(agent, selectedModel),
    }),
    action: {
      kind: 'new_session',
      cwd: cwd.trim() || defaultCwd,
      agent,
      prompt: draft,
      permissionMode,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(activeEffort ? { effort: activeEffort } : {}),
      ...(disableSkills ? { disableSkills: true } : {}),
      ...(agent !== 'opencode' && safeMode ? { safeMode: true } : {}),
      ...(worktree ? { worktree: true } : {}),
      ...(agent === 'native' ? { billingMode: nativeBillingMode } : {}),
    },
  });

  // Only offer commands whose handler exists on this screen.
  const slashAvailable: TillrAction[] = [
    ...(onListModels ? (['model'] as const) : []),
    'sub',
    'help',
    'options',
    'extensions',
    'new',
    'new-in',
    'chats',
    ...(quotaEntries.length > 0 ? (['quota'] as const) : []),
    'settings',
    'system',
  ];

  const usageAgent: 'agy' | 'claude' | null =
    activeSheet === 'usage-agy'
      ? 'agy'
      : activeSheet === 'usage-claude'
        ? 'claude'
        : null;
  const activeUsageQuota = usageAgent && quota ? quota[usageAgent] : null;

  useEffect(() => {
    if (usageAgent && !hasChatQuota(usageAgent, activeUsageQuota)) {
      setActiveSheet(null);
    }
  }, [usageAgent, activeUsageQuota]);

  return (
    <div className="h-full flex flex-col bg-surface-base safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-white/[0.06] bg-[#111113]/90 backdrop-blur-md">
        <button
          type="button"
          onClick={onOpenDrawer}
          aria-label="Open chats"
          className="relative shrink-0 rounded-xl active:scale-95 transition-transform"
        >
          <TillrWordmark className="text-zinc-400 text-[2.25rem]" />
          {unreadCount > 0 && (
            <span
              aria-label={`${unreadCount} unread chats`}
              className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-zinc-200 ring-2 ring-[#111113]"
            />
          )}
        </button>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh"
            className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-zinc-300' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings()}
            aria-label="Settings"
            className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
          >
            <Settings className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setActiveSheet('menu')}
            aria-label="More options"
            aria-haspopup="dialog"
            aria-expanded={activeSheet === 'menu'}
            className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-4 py-6 flex flex-col items-center justify-center gap-4">
        <h1 className="text-[44px] leading-none">
          <TillrWordmark />
        </h1>
        {error && (
          <div className="max-w-md rounded-xl bg-red-500/10 border border-red-500/20 px-3 py-1.5 text-xs text-red-300">
            {error}
          </div>
        )}
      </main>

      <Composer
        voiceApi={voiceApi}
        running={false}
        disabled={creating}
        sendDisabled={nativeBlocked || !(cwd.trim() || defaultCwd)}
        draftInsert={draftInsert}
        resetSeq={composerResetSeq}
        getSlashEntries={(q) => filterSlashCommands(agent, q, slashAvailable)}
        onSlashSelect={handleSlashSelect}
        canRunSlash={() => !creating}
        onSend={handleSend}
        onStop={() => {}}
        onSchedule={
          onScheduleDraft ? (draft) => onScheduleDraft(buildSchedulePrefill(draft, false)) : undefined
        }
        quotaDepletedAction={
          onScheduleDraft && depletedQuota
            ? {
                label: depletedQuota.label,
                onClick: (draft) => onScheduleDraft(buildSchedulePrefill(draft, true)),
              }
            : null
        }
        footer={(() => {
          const hasOptionsOverride =
            preset !== 'full' ||
            (agent === 'claude' && (permissionMode !== 'auto' || chrome));
          return (
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-nowrap items-center gap-1 min-w-0">
                <button
                  type="button"
                  onClick={openFolderSheet}
                  aria-label="Select project folder"
                  title={cwd ? shortenPath(cwd) : 'Select folder'}
                  className="min-w-0 shrink max-w-[9.5rem] h-9 inline-flex items-center gap-1 rounded-full px-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100 transition-colors overflow-hidden"
                >
                  <Folder className="w-3.5 h-3.5 text-amber-300/80 shrink-0" />
                  <span className="truncate">{folderNameFromPath(cwd)}</span>
                  <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
                </button>

                <button
                  type="button"
                  aria-label={`Subscription: ${agentMeta(agent).label}`}
                  title={agentMeta(agent).label}
                  onClick={() => setActiveSheet('provider')}
                  className="h-9 inline-flex items-center gap-0.5 px-2 rounded-full text-zinc-100 hover:bg-white/[0.06] transition-all active:scale-95 shrink-0"
                >
                  <AgentIcon agent={agent} className={`w-3.5 h-3.5 ${agentMeta(agent).text}`} />
                  <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
                </button>

                {onListModels && (
                  <button
                    type="button"
                    onClick={() => setActiveSheet('model')}
                    aria-label={`Model: ${selectedModelLabel}`}
                    className={`${CHIP} min-w-0 shrink max-w-[10.5rem] overflow-hidden ${
                      selectedModel
                        ? 'text-[#f4f4f5] hover:text-white'
                        : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    <span className="truncate">{selectedModelLabel}</span>
                    <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
                  </button>
                )}

                {efforts.length > 0 && (!selectedModel || !onListModels || agentModels) && (
                  <EffortChip
                    effort={activeEffort}
                    onCycle={() => setEffort(cycleEffort(activeEffort, efforts))}
                  />
                )}

                <OptionsChip
                  customized={hasOptionsOverride}
                  ariaLabel={hasOptionsOverride ? 'Options, customized' : 'Options'}
                  onClick={() => setActiveSheet('options')}
                />
              </div>
              {nativeBlocked && (
                <p role="alert" className="px-1 text-[11px] text-amber-300">
                  <button
                    type="button"
                    onClick={() => setActiveSheet('options')}
                    className="text-left underline decoration-dotted underline-offset-2"
                  >
                    ⚠ {NATIVE_NO_KEY_WARNING}
                  </button>
                </p>
              )}
            </div>
          );
        })()}
      />

      {/* Provider / Subscription Picker Sheet */}
      <SlashHelpSheet open={showHelp} onClose={() => setShowHelp(false)} />

      <BottomSheet
        open={activeSheet === 'provider'}
        onClose={() => setActiveSheet(null)}
        title="Select Subscription"
        subtitle="Choose which agent runs this chat"
        bodyClassName="space-y-1.5"
      >
        <div className="rounded-[24px] bg-surface-base border border-white/[0.06] divide-y divide-white/[0.04] overflow-hidden">
          {AGENT_ORDER.map((a) => {
            const isSelected = agent === a;
            return (
              <button
                key={a}
                type="button"
                aria-pressed={isSelected}
                onClick={() => {
                  setAgent(a);
                  setActiveSheet(null);
                }}
                className={`w-full flex items-center gap-3 px-4 py-3 text-left transition-colors ${
                  isSelected
                    ? 'bg-white/[0.09] text-[#f4f4f5]'
                    : 'text-zinc-300 hover:bg-white/[0.04]'
                }`}
              >
                <span className="w-8 h-8 rounded-lg bg-white/[0.06] flex items-center justify-center shrink-0 text-zinc-100">
                  <AgentIcon agent={a} className="w-4 h-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">{agentMeta(a).label}</p>
                  <p className="text-xs text-zinc-500 truncate">{agentSubscription(a)}</p>
                </div>
                {isSelected && <Check className="w-4 h-4 text-zinc-100 shrink-0" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Launch Options Sheet (Unified single-page layout) */}
      <OptionsSheet
        open={activeSheet === 'options'}
        onClose={() => setActiveSheet(null)}
        mode="new"
        summary={
          agent === 'native' ? (
            <div
              role="group"
              aria-label="Billing"
              className="inline-flex shrink-0 items-center p-0.5 h-9 self-start rounded-full bg-white/[0.06] border border-white/[0.08] whitespace-nowrap"
            >
              {(['api-key', 'local'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={nativeBillingMode === mode}
                  onClick={() => handleBillingModeChange(mode)}
                  className={`h-8 rounded-full px-2 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    nativeBillingMode === mode
                      ? 'bg-accent/20 text-accent-soft ring-1 ring-accent/40'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {nativeBillingLabel(mode)}
                </button>
              ))}
            </div>
          ) : undefined
        }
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
        verification={
          <SupervisorSection
            agent={agent}
            projectPath={verifyCwd || undefined}
            api={verifyApi}
            verify={verify}
            verifyError={verifyError}
            verifyLoading={verifyLoading}
            onVerifyRetry={reloadVerify}
            onVerifyChange={setVerify}
            value={supervisorValue}
            onChange={(changes) => setSupervisorOverrides((prev) => ({ ...prev, ...changes }))}
          />
        }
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

      {/* Project Folder Picker Sheet */}
      <BottomSheet
        open={activeSheet === 'folder'}
        onClose={() => setActiveSheet(null)}
        title="Project Folder"
        headerRight={
          onCreateProject ? (
            <button
              type="button"
              onClick={() => {
                setShowCreateInput((v) => !v);
                setFolderError(null);
              }}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:text-white hover:bg-white/[0.06] transition-colors"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>{showCreateInput ? 'Cancel' : 'New folder'}</span>
            </button>
          ) : undefined
        }
        bodyClassName="space-y-3.5"
      >
        {showCreateInput && onCreateProject && (
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="my-new-project"
              autoCapitalize="none"
              autoCorrect="off"
              className="flex-1 rounded-xl bg-surface-base border border-white/[0.2] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={creatingFolder || !newFolderName.trim()}
              onClick={() => handleCreateFolder(newFolderName)}
              className="rounded-xl bg-zinc-100 hover:bg-white disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-surface-base shrink-0"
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
          onSelect={(path) => {
            setCwd(path);
            if (projects.length > 0 || generalDir) setActiveSheet(null);
          }}
          onCreateFolder={onCreateProject ? handleCreateFolder : undefined}
          creatingFolder={creatingFolder}
          listClassName="rounded-[24px]"
        />
      </BottomSheet>

      {/* Model Picker Sheet */}
      <BottomSheet
        open={activeSheet === 'model'}
        onClose={() => setActiveSheet(null)}
        title={`Select Model (${agent})`}
        subtitle={agentModels?.plan ?? `Available to your ${agent} account`}
        bodyClassName="space-y-3"
      >
        {modelsError && <p className="text-xs text-red-400">{modelsError}</p>}

        <button
          type="button"
          onClick={() => {
            setSelectedModels((prev) => ({ ...prev, [agent]: undefined }));
            setActiveSheet(null);
          }}
          className={`w-full flex items-center justify-between gap-2 rounded-full px-4 py-2.5 text-left border transition-colors ${
            !selectedModel
              ? 'bg-white/[0.1] border-white/[0.2] text-[#f4f4f5]'
              : 'bg-surface-base border-white/[0.06] text-zinc-300 hover:bg-white/[0.03]'
          }`}
        >
          <div className="min-w-0">
            <p className="text-sm font-medium">{DEFAULT_MODEL_TITLE}</p>
            <p className="text-xs text-zinc-500">
              {defaultModelDescription(
                agentModels,
                agent === 'native' ? nativeDefaultModel : undefined,
              )}
            </p>
          </div>
          {!selectedModel && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
        </button>

        {loadingModels && !agentModels ? (
          <p className="text-xs text-zinc-500 text-center py-4">Loading models...</p>
        ) : agentModels ? (
          <div className="space-y-3">
            {modelGroups.map((group) => (
              <div key={group} className="space-y-1.5">
                {group && (
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 px-1">
                    {group}
                  </p>
                )}
                <div className="rounded-[24px] bg-surface-base border border-white/[0.06] divide-y divide-white/[0.04] overflow-hidden">
                  {shownModels
                    .filter((m) => m.group === group)
                    .map((opt) => {
                      const isSelected = selectedModel === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            setSelectedModels((prev) => ({ ...prev, [agent]: opt.value }));
                            setActiveSheet(null);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-4 py-3 text-left transition-colors ${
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
      </BottomSheet>

      <BottomSheet
        open={activeSheet === 'menu'}
        onClose={() => setActiveSheet(null)}
        title="Usage"
      >
        <button
          type="button"
          onClick={() => setActiveSheet('options')}
          className="mb-2 w-full min-h-[52px] flex items-center gap-3.5 rounded-xl px-3 py-3 text-left text-[15px] text-zinc-100 hover:bg-white/[0.04] active:bg-white/[0.07] transition-colors"
        >
          <SlidersHorizontal className="w-5 h-5 text-zinc-400 shrink-0" />
          <span>Options</span>
        </button>
        {quotaEntries.length > 0 ? (
          <div className="-mx-5 -my-4 divide-y divide-white/[0.04]">
            {quotaEntries.map((entry) => (
              <button
                key={entry.agent}
                type="button"
                onClick={() => setActiveSheet(entry.agent === 'agy' ? 'usage-agy' : 'usage-claude')}
                className="w-full min-h-[52px] flex items-center gap-3.5 px-5 py-3 text-left text-[15px] text-zinc-100 hover:bg-white/[0.04] active:bg-white/[0.07] transition-colors"
              >
                <ChatQuotaSummary
                  agent={entry.agent}
                  data={entry.data}
                  label={agentMeta(entry.agent).label}
                />
              </button>
            ))}
          </div>
        ) : (
          <p className="text-sm text-zinc-400 py-2">No usage data available.</p>
        )}
      </BottomSheet>

      {usageAgent && activeUsageQuota && hasChatQuota(usageAgent, activeUsageQuota) && (
        <QuotaDetailsSheet
          open
          onClose={() => setActiveSheet(null)}
          agent={usageAgent}
          data={activeUsageQuota}
        />
      )}
    </div>
  );
}
