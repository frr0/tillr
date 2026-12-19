import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  EffortLevel,
  ExtensionsResponse,
  ImageAttachment,
  ModelsResponse,
  ConversationSummary,
  ProjectInfo,
  QuotaResponse,
  ToggleExtensionRequest,
} from '@shellgui/shared';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  Folder,
  FolderPlus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';
import { cycleEffort, effortLabel, effortsFor } from '../effort';
import { BottomSheet } from '../components/BottomSheet';
import { CommandsSheet } from '../components/CommandsSheet';
import { ProjectFolderList } from '../components/ProjectFolderList';
import { AgentIcon } from '../components/AgentIcon';
import { Composer } from '../components/Composer';
import { HelmLogo } from '../components/HelmLogo';
import { HomeQuotaBar } from '../components/QuotaStrip';

type LaunchPreset = 'full' | 'lite' | 'custom';
type McpMode = 'default' | 'none' | 'custom';
type NewChatSheet = 'folder' | 'model' | 'options' | 'configure' | 'commands';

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
  onRefresh: () => void;
  onOpenSettings: () => void;
  onStartChat: (
    req: CreateSessionRequest,
    initialPrompt?: string,
    initialImages?: ImageAttachment[],
  ) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onGetExtensions?: (agent: AgentType) => Promise<ExtensionsResponse>;
  onToggleExtension?: (req: ToggleExtensionRequest) => Promise<ExtensionsResponse>;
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
  onRefresh,
  onOpenSettings,
  onStartChat,
  onCreateProject,
  onListModels,
  onGetExtensions,
  onToggleExtension,
}: NewChatPageProps) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(defaultCwd);
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [selectedModels, setSelectedModels] = useState<Partial<Record<AgentType, string>>>({});
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<AgentType, ModelsResponse>>>({});
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const [preset, setPreset] = useState<LaunchPreset>('full');
  const [effort, setEffort] = useState<EffortLevel | undefined>(undefined);
  const [disableSkills, setDisableSkills] = useState(false);
  const [safeMode, setSafeMode] = useState(false);
  const [mcpMode, setMcpMode] = useState<McpMode>('default');
  const [customMcps, setCustomMcps] = useState<string[]>([]);

  const [activeSheet, setActiveSheet] = useState<NewChatSheet | null>(null);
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
    if (activeSheet !== 'model' || !onListModels || modelsByAgent[agent]) return;
    let cancelled = false;
    setLoadingModels(true);
    setModelsError(null);
    onListModels(agent)
      .then((res) => {
        if (!cancelled) {
          setModelsByAgent((prev) => ({ ...prev, [agent]: res }));
        }
      })
      .catch((err) => {
        if (!cancelled) setModelsError((err as Error).message || 'Failed to load models');
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSheet, agent, onListModels, modelsByAgent]);

  useEffect(() => {
    if (activeSheet !== 'configure' || !onGetExtensions) return;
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
    setPreset(next);
    if (next === 'full') {
      setEffort(undefined);
      setDisableSkills(false);
      setSafeMode(false);
      setMcpMode('default');
    } else {
      setEffort('low');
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

  const toggleCustomMcp = (id: string) => {
    setPreset('custom');
    setMcpMode('custom');
    setCustomMcps((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id].sort(),
    );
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
    const targetCwd = cwd.trim() || defaultCwd || '/home/francesco/Progetti';
    if (!targetCwd) return null;
    const req: CreateSessionRequest = {
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    };
    const selectedModel = selectedModels[agent];
    if (selectedModel) req.model = selectedModel;
    if (activeEffort) req.effort = activeEffort;
    if (disableSkills) req.disableSkills = true;
    if (safeMode) req.safeMode = true;
    if (mcpMode === 'none') {
      req.enabledMcps = [];
    } else if (mcpMode === 'custom') {
      req.enabledMcps = [...customMcps].sort();
    }
    return req;
  };

  const handleSend = (text: string, images?: ImageAttachment[]) => {
    const req = buildRequest();
    if (!req) return;
    onStartChat(req, text, images);
  };

  const handleSelectCommand = (command: string) => {
    if (creating) return;
    setDraftInsert((prev) => ({ text: command, seq: (prev?.seq ?? 0) + 1 }));
  };

  const selectedModel = selectedModels[agent];
  const agentModels = modelsByAgent[agent];
  const selectedModelLabel = selectedModel
    ? (agentModels?.models.find((m) => m.value === selectedModel)?.label ?? selectedModel)
    : 'Auto model';
  const efforts = effortsFor(agentModels?.models, selectedModel);
  const activeEffort = effort && efforts.includes(effort) ? effort : undefined;
  const modelGroups = [...new Set(agentModels?.models.map((m) => m.group))];

  const mcpSummary =
    mcpMode === 'default' ? 'Default' : mcpMode === 'none' ? 'Off' : `${customMcps.length} sel`;

  const pillClass = (active: boolean) =>
    `px-3 py-1.5 rounded-full text-[11px] font-medium border text-center transition-colors disabled:opacity-50 ${
      active
        ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
        : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
    }`;

  return (
    <div className="h-full flex flex-col bg-[#171715] safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-white/[0.06] bg-[#171715]/90 backdrop-blur-md">
        <button
          type="button"
          onClick={onOpenDrawer}
          aria-label="Open chats"
          className="relative shrink-0 rounded-xl active:scale-95 transition-transform"
        >
          <HelmLogo className="w-8 h-8" />
          {unreadCount > 0 && (
            <span
              aria-label={`${unreadCount} unread chats`}
              className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-[#d97757] ring-2 ring-[#171715]"
            />
          )}
        </button>

        <div className="flex items-center gap-1.5 min-w-0">
          <HomeQuotaBar quota={quota} />
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-[#d97757]' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Settings"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-4 py-6 flex flex-col justify-center">
        <div className="w-full max-w-md mx-auto space-y-5">
          <div className="text-center space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight text-[#f4f3ee]">Helm</h1>
            <p className="text-xs text-zinc-400">
              Choose a project folder and agent, then type below
            </p>
          </div>

          {error && (
            <div className="rounded-2xl bg-red-500/12 border border-red-500/25 px-3.5 py-2.5 text-xs text-red-300">
              {error}
            </div>
          )}

          {/* Project folder selector (desktop-style) */}
          <button
            type="button"
            onClick={() => {
              setFolderQuery('');
              setShowCreateInput(false);
              setFolderError(null);
              setActiveSheet('folder');
            }}
            aria-label="Select project folder"
            className="w-full flex items-center gap-2.5 rounded-full bg-[#21201e] hover:bg-[#272623] active:scale-[0.99] border border-white/[0.08] px-4 py-3 text-left transition-all"
          >
            <Folder className="w-4 h-4 text-[#d97757] shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2 min-w-0">
                <span className="text-sm font-medium text-[#f4f3ee] truncate">
                  {folderNameFromPath(cwd)}
                </span>
                {cwd && (
                  <span className="text-[11px] text-zinc-500 truncate">{shortenPath(cwd)}</span>
                )}
              </div>
            </div>
            <ChevronDown className="w-4 h-4 text-zinc-500 shrink-0" />
          </button>

          {/* Single compact row: Subscription (agent) + Model + Options + Commands */}
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <div
              role="group"
              aria-label="Subscription"
              className="inline-flex items-center p-0.5 rounded-full bg-[#21201e] border border-white/[0.08] shrink-0"
            >
              <button
                type="button"
                aria-label="agy"
                title="Antigravity"
                onClick={() => setAgent('agy')}
                className={`w-7 h-7 flex items-center justify-center rounded-full transition-all active:scale-95 ${
                  agent === 'agy'
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/50'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
              >
                <AgentIcon agent="agy" className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label="claude"
                title="Claude Code"
                onClick={() => setAgent('claude')}
                className={`w-7 h-7 flex items-center justify-center rounded-full transition-all active:scale-95 ${
                  agent === 'claude'
                    ? 'bg-[#d97757]/20 text-[#e8967a] ring-1 ring-[#d97757]/60'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
              >
                <AgentIcon agent="claude" className="w-3.5 h-3.5" />
              </button>
            </div>

            {onListModels && (
              <button
                type="button"
                onClick={() => setActiveSheet('model')}
                aria-label={`Model: ${selectedModelLabel}`}
                className={`flex-1 min-w-[92px] h-9 flex items-center justify-between gap-1 rounded-full px-2.5 text-xs font-medium border transition-colors ${
                  selectedModel
                    ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#f4f3ee]'
                    : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
                }`}
              >
                <span className="truncate">{selectedModelLabel}</span>
                <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setActiveSheet('options')}
              aria-label="Launch options"
              className={`h-9 inline-flex items-center gap-1 rounded-full px-2 text-xs font-medium border transition-colors shrink-0 ${
                activeSheet === 'options' ||
                preset !== 'full' ||
                (agent === 'claude' && permissionMode !== 'auto')
                  ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#e8967a]'
                  : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
              <span>
                {preset === 'full' ? 'Options' : preset === 'lite' ? 'Lite' : 'Custom'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSheet('commands')}
              disabled={creating}
              aria-label="Commands"
              className={`h-9 inline-flex items-center gap-1 rounded-full px-2 text-xs font-medium border transition-colors shrink-0 disabled:opacity-50 ${
                activeSheet === 'commands'
                  ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#e8967a]'
                  : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
              }`}
            >
              <Terminal className="w-3.5 h-3.5 shrink-0 opacity-80" />
              <span>Commands</span>
            </button>
          </div>
        </div>
      </main>

      <Composer
        running={false}
        disabled={creating}
        draftInsert={draftInsert}
        onSend={handleSend}
        onStop={() => {}}
      />

      {/* Launch Options Sheet */}
      <BottomSheet
        open={activeSheet === 'options'}
        onClose={() => setActiveSheet(null)}
        title="Launch options"
        subtitle={
          agent === 'claude'
            ? 'Configure preset, tools, and Claude permissions'
            : 'Configure preset, effort, and tools'
        }
        bodyClassName="space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-medium text-zinc-400 mr-0.5">Mode</span>
            <button
              type="button"
              onClick={() => applyPreset('full')}
              className={pillClass(preset === 'full')}
            >
              Full
            </button>
            <button
              type="button"
              onClick={() => applyPreset('lite')}
              className={pillClass(preset === 'lite')}
            >
              Lite
            </button>
            {preset === 'custom' && <span className={pillClass(true)}>Custom</span>}
          </div>
          {onGetExtensions && (
            <button
              type="button"
              onClick={() => setActiveSheet('configure')}
              className={pillClass(false)}
            >
              Configure...
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              setEffort(cycleEffort(activeEffort, efforts));
              setPreset('custom');
            }}
            disabled={efforts.length === 0}
            className={pillClass(Boolean(activeEffort))}
          >
            Effort: {effortLabel(activeEffort)}
          </button>
          <button
            type="button"
            onClick={() => {
              setDisableSkills((v) => !v);
              setPreset('custom');
            }}
            className={pillClass(disableSkills)}
          >
            Skills: {disableSkills ? 'Off' : 'On'}
          </button>
          <button
            type="button"
            onClick={() => {
              setMcpMode((cur) => (cur === 'default' ? 'none' : 'default'));
              setPreset('custom');
            }}
            className={pillClass(mcpMode !== 'default')}
          >
            MCP: {mcpSummary}
          </button>
          <button
            type="button"
            onClick={() => {
              setSafeMode((v) => !v);
              setPreset('custom');
            }}
            className={pillClass(safeMode)}
          >
            Safe
          </button>
        </div>

        {agent === 'claude' && (
          <div className="space-y-1.5">
            <span className="block text-[11px] font-medium text-zinc-400">Claude Mode</span>
            <div className="grid grid-cols-3 gap-2">
              {(['auto', 'bypassPermissions', 'plan'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPermissionMode(mode)}
                  className={pillClass(permissionMode === mode)}
                >
                  {mode === 'bypassPermissions' ? 'bypass' : mode}
                </button>
              ))}
            </div>
          </div>
        )}
      </BottomSheet>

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
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-[#e8967a] hover:text-[#f0a88f] hover:bg-white/[0.06] transition-colors"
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
              className="flex-1 rounded-xl bg-[#171715] border border-[#d97757]/50 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={creatingFolder || !newFolderName.trim()}
              onClick={() => handleCreateFolder(newFolderName)}
              className="rounded-xl bg-[#d97757] hover:bg-[#e08364] disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-white shrink-0"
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
              ? 'bg-[#d97757]/15 border-[#d97757] text-[#f4f3ee]'
              : 'bg-[#171715] border-white/[0.06] text-zinc-300 hover:bg-white/[0.03]'
          }`}
        >
          <div className="min-w-0">
            <p className="text-sm font-medium">Default model (auto)</p>
            <p className="text-xs text-zinc-500">Use the agent&apos;s default model</p>
          </div>
          {!selectedModel && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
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
                <div className="rounded-[24px] bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04] overflow-hidden">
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
                            setActiveSheet(null);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-4 py-3 text-left transition-colors ${
                            isSelected
                              ? 'bg-[#d97757]/15 text-[#f4f3ee]'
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
                          {isSelected && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
                        </button>
                      );
                    })}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </BottomSheet>

      {/* Configure Extensions Sheet */}
      <BottomSheet
        open={activeSheet === 'configure'}
        onClose={() => setActiveSheet(null)}
        title={`Configure (${agent})`}
        subtitle="Session MCPs and global extensions"
        bodyClassName="space-y-4"
        footer={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveSheet('options')}
              className="inline-flex items-center justify-center gap-1 rounded-full bg-[#171715] border border-white/[0.08] px-4 py-3 text-sm font-medium text-zinc-200 hover:bg-white/[0.05] transition-colors shrink-0"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Back</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSheet(null)}
              className="flex-1 rounded-full bg-[#d97757] hover:bg-[#e08364] py-3 text-sm font-semibold text-white transition-all"
            >
              Done
            </button>
          </div>
        }
      >
        {extError && <p className="text-xs text-red-400">{extError}</p>}

        <div className="rounded-xl bg-[#171715] border border-white/[0.06] p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">Session MCPs</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setMcpMode('default');
                  setPreset('custom');
                }}
                className={pillClass(mcpMode === 'default')}
              >
                Default
              </button>
              <button
                type="button"
                onClick={() => {
                  setMcpMode('none');
                  setPreset('custom');
                }}
                className={pillClass(mcpMode === 'none')}
              >
                Off
              </button>
              <button
                type="button"
                onClick={() => {
                  if (mcpMode !== 'custom' && extensions) {
                    setCustomMcps(
                      extensions.mcps.filter((m) => m.enabled).map((m) => m.id).sort(),
                    );
                  }
                  setMcpMode('custom');
                  setPreset('custom');
                }}
                className={pillClass(mcpMode === 'custom')}
              >
                Custom
              </button>
            </div>
          </div>
          {mcpMode === 'custom' && extensions && (
            <div className="divide-y divide-white/[0.04] rounded-xl border border-white/[0.06]">
              {extensions.mcps.length === 0 ? (
                <p className="px-3 py-2 text-xs text-zinc-500">No MCP servers configured</p>
              ) : (
                extensions.mcps.map((m) => {
                  const checked = customMcps.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => toggleCustomMcp(m.id)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left text-xs text-zinc-200 hover:bg-white/[0.03]"
                    >
                      <span className="truncate">{m.name}</span>
                      <span
                        className={`w-4 h-4 rounded-md flex items-center justify-center border ${
                          checked
                            ? 'bg-[#d97757] border-[#d97757] text-white'
                            : 'border-zinc-600'
                        }`}
                      >
                        {checked && <Check className="w-3 h-3" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        {loadingExt ? (
          <p className="text-xs text-zinc-500 text-center py-4">Loading MCPs & plugins...</p>
        ) : extensions ? (
          <>
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-zinc-400">
                Global MCP Servers ({extensions.mcps.length})
              </p>
              <div className="rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                {extensions.mcps.length === 0 ? (
                  <p className="px-3.5 py-3 text-xs text-zinc-500">No MCP servers found</p>
                ) : (
                  extensions.mcps.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-zinc-200 truncate">
                          {item.name}
                        </p>
                        {item.summary && (
                          <p className="text-[11px] text-zinc-500 truncate">{item.summary}</p>
                        )}
                      </div>
                      {onToggleExtension && (
                        <button
                          type="button"
                          disabled={togglingExtId === `mcp:${item.id}`}
                          onClick={() => handleToggleGlobalExt('mcp', item.id, !item.enabled)}
                          className={pillClass(item.enabled)}
                        >
                          {item.enabled ? 'On' : 'Off'}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>

            {extensions.plugins.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-zinc-400">
                  Plugins ({extensions.plugins.length})
                </p>
                <div className="rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                  {extensions.plugins.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-zinc-200 truncate">
                          {item.name}
                        </p>
                        {item.summary && (
                          <p className="text-[11px] text-zinc-500 truncate">{item.summary}</p>
                        )}
                      </div>
                      {onToggleExtension && (
                        <button
                          type="button"
                          disabled={togglingExtId === `plugin:${item.id}`}
                          onClick={() =>
                            handleToggleGlobalExt('plugin', item.id, !item.enabled)
                          }
                          className={pillClass(item.enabled)}
                        >
                          {item.enabled ? 'On' : 'Off'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : null}
      </BottomSheet>
      <CommandsSheet
        open={activeSheet === 'commands'}
        onClose={() => setActiveSheet(null)}
        agent={agent}
        insertOnly
        onSelectCommand={(command) => handleSelectCommand(command)}
      />
    </div>
  );
}
