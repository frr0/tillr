import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  EffortLevel,
  ExtensionsResponse,
  ImageAttachment,
  ModelsResponse,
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
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { AgentIcon } from '../components/AgentIcon';
import { Composer } from '../components/Composer';
import { HelmLogo } from '../components/HelmLogo';
import { HomeQuotaBar } from '../components/QuotaStrip';

type LaunchPreset = 'full' | 'lite' | 'custom';
type McpMode = 'default' | 'none' | 'custom';

function cycleEffort(cur: EffortLevel | undefined): EffortLevel | undefined {
  if (!cur) return 'low';
  if (cur === 'low') return 'medium';
  if (cur === 'medium') return 'high';
  return undefined;
}

function effortLabel(effort: EffortLevel | undefined): string {
  if (!effort) return 'Auto';
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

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
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(projects[0]?.path ?? '');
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

  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [folderQuery, setFolderQuery] = useState('');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [showConfigure, setShowConfigure] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [loadingExt, setLoadingExt] = useState(false);
  const [togglingExtId, setTogglingExtId] = useState<string | null>(null);
  const [extError, setExtError] = useState<string | null>(null);

  useEffect(() => {
    if (!cwd && projects[0]?.path) {
      setCwd(projects[0].path);
    }
  }, [cwd, projects]);

  useEffect(() => {
    if (!showModelPicker || !onListModels || modelsByAgent[agent]) return;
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
  }, [showModelPicker, agent, onListModels, modelsByAgent]);

  useEffect(() => {
    if (!showConfigure || !onGetExtensions) return;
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
  }, [showConfigure, agent, onGetExtensions]);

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
      setShowFolderPicker(false);
    } catch (err) {
      setFolderError((err as Error).message || 'Failed to create folder');
    } finally {
      setCreatingFolder(false);
    }
  };

  const buildRequest = (): CreateSessionRequest | null => {
    const targetCwd = cwd.trim() || projects[0]?.path || '/home/francesco/Progetti';
    if (!targetCwd) return null;
    const req: CreateSessionRequest = {
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    };
    const selectedModel = selectedModels[agent];
    if (selectedModel) req.model = selectedModel;
    if (effort) req.effort = effort;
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

  const selectedModel = selectedModels[agent];
  const agentModels = modelsByAgent[agent];
  const selectedModelLabel = selectedModel
    ? (agentModels?.models.find((m) => m.value === selectedModel)?.label ?? selectedModel)
    : 'Auto model';
  const modelGroups = [...new Set(agentModels?.models.map((m) => m.group))];

  const mcpSummary =
    mcpMode === 'default' ? 'Default' : mcpMode === 'none' ? 'Off' : `${customMcps.length} sel`;

  const q = folderQuery.trim().toLowerCase();
  const filteredProjects = q
    ? projects.filter((p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
    : projects;

  const pillClass = (active: boolean) =>
    `px-3 py-1.5 rounded-full text-[11px] font-medium border text-center transition-colors ${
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
              setShowFolderPicker(true);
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

          {/* Single compact row: Subscription (agent) + Model + Options */}
          <div className="flex items-center gap-2">
            <div
              role="group"
              aria-label="Subscription"
              className="inline-flex items-center p-1 rounded-full bg-[#21201e] border border-white/[0.08] shrink-0"
            >
              <button
                type="button"
                aria-label="agy"
                title="Antigravity"
                onClick={() => setAgent('agy')}
                className={`w-8 h-8 flex items-center justify-center rounded-full transition-all active:scale-95 ${
                  agent === 'agy'
                    ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-400/50'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
              >
                <AgentIcon agent="agy" className="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="claude"
                title="Claude Code"
                onClick={() => setAgent('claude')}
                className={`w-8 h-8 flex items-center justify-center rounded-full transition-all active:scale-95 ${
                  agent === 'claude'
                    ? 'bg-[#d97757]/20 text-[#e8967a] ring-1 ring-[#d97757]/60'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
              >
                <AgentIcon agent="claude" className="w-4 h-4" />
              </button>
            </div>

            {onListModels && (
              <button
                type="button"
                onClick={() => setShowModelPicker(true)}
                aria-label={`Model: ${selectedModelLabel}`}
                className={`flex-1 min-w-0 h-10 flex items-center justify-between gap-1.5 rounded-full px-3.5 text-xs font-medium border transition-colors ${
                  selectedModel
                    ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#f4f3ee]'
                    : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
                }`}
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Sparkles className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                  <span className="truncate">{selectedModelLabel}</span>
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowOptions((v) => !v)}
              aria-label="Launch options"
              className={`h-10 inline-flex items-center gap-1.5 rounded-full px-3.5 text-xs font-medium border transition-colors shrink-0 ${
                showOptions || preset !== 'full' || (agent === 'claude' && permissionMode !== 'auto')
                  ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#e8967a]'
                  : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>
                {preset === 'full' ? 'Options' : preset === 'lite' ? 'Lite' : 'Custom'}
              </span>
            </button>
          </div>

          {/* Expandable launch options */}
          {showOptions && (
            <div className="rounded-[24px] bg-[#21201e] border border-white/[0.08] p-3.5 space-y-3">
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
                    onClick={() => setShowConfigure(true)}
                    className={pillClass(false)}
                  >
                    Configure...
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setEffort((cur) => cycleEffort(cur));
                    setPreset('custom');
                  }}
                  className={pillClass(Boolean(effort))}
                >
                  Effort: {effortLabel(effort)}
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
                  <div className="grid grid-cols-3 gap-1.5">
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
            </div>
          )}
        </div>
      </main>

      <Composer
        running={false}
        disabled={creating}
        onSend={handleSend}
        onStop={() => {}}
      />

      {/* Project Folder Picker Sheet */}
      {showFolderPicker && (
        <div
          role="dialog"
          aria-label="Project Folder"
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-[28px] bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-3.5 shadow-2xl">
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#f4f3ee]">Project Folder</h2>
              <div className="flex items-center gap-2">
                {onCreateProject && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowCreateInput((v) => !v);
                      setFolderError(null);
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium text-[#e8967a] hover:text-[#f0a88f]"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    <span>{showCreateInput ? 'Cancel' : 'New folder'}</span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close folder picker"
                  onClick={() => setShowFolderPicker(false)}
                  className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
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

            {projects.length > 0 ? (
              <>
                <div className="relative">
                  <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={folderQuery}
                    onChange={(e) => setFolderQuery(e.target.value)}
                    placeholder="Search project folder..."
                    className="w-full rounded-full bg-[#171715] border border-white/[0.08] pl-10 pr-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60"
                  />
                </div>
                <div className="max-h-64 overflow-y-auto rounded-[24px] bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                  {filteredProjects.length === 0 ? (
                    <div className="px-3.5 py-4 text-center space-y-2">
                      <p className="text-xs text-zinc-500">No matching folders</p>
                      {onCreateProject && folderQuery.trim() && (
                        <button
                          type="button"
                          disabled={creatingFolder}
                          onClick={() => handleCreateFolder(folderQuery.trim())}
                          className="inline-flex items-center gap-1.5 rounded-full bg-[#d97757]/15 border border-[#d97757]/40 px-3 py-1.5 text-xs font-medium text-[#e8967a]"
                        >
                          <FolderPlus className="w-3.5 h-3.5" />
                          Create &quot;{folderQuery.trim()}&quot;
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredProjects.map((p) => {
                      const selected = cwd === p.path;
                      return (
                        <button
                          key={p.path}
                          type="button"
                          onClick={() => {
                            setCwd(p.path);
                            setShowFolderPicker(false);
                          }}
                          className={`w-full flex items-center gap-2.5 px-3.5 py-3 text-left text-sm transition-colors ${
                            selected
                              ? 'bg-[#d97757]/15 text-[#f4f3ee] font-medium'
                              : 'text-zinc-300 hover:bg-white/[0.03]'
                          }`}
                        >
                          <Folder
                            className={`w-4 h-4 shrink-0 ${
                              selected ? 'text-[#d97757]' : 'text-zinc-500'
                            }`}
                          />
                          <span className="truncate flex-1">{p.name}</span>
                          {selected && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            ) : (
              <input
                type="text"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/home/francesco/Progetti/..."
                className="w-full rounded-xl bg-[#171715] border border-white/[0.08] px-3.5 py-3 text-sm text-zinc-100"
              />
            )}
          </div>
        </div>
      )}

      {/* Model Picker Sheet */}
      {showModelPicker && (
        <div
          role="dialog"
          aria-label={`Select Model (${agent})`}
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg max-h-[85vh] overflow-y-auto mx-auto rounded-t-[28px] bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-3 shadow-2xl">
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#f4f3ee]">Select Model ({agent})</h2>
              <button
                type="button"
                aria-label="Close model picker"
                onClick={() => setShowModelPicker(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {modelsError && <p className="text-xs text-red-400">{modelsError}</p>}

            <button
              type="button"
              onClick={() => {
                setSelectedModels((prev) => ({ ...prev, [agent]: undefined }));
                setShowModelPicker(false);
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
              <div className="space-y-3 max-h-[52vh] overflow-y-auto pr-0.5">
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
                                setShowModelPicker(false);
                              }}
                              className={`w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors ${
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
          </div>
        </div>
      )}

      {/* Configure Extensions Sheet */}
      {showConfigure && (
        <div
          role="dialog"
          aria-label={`Configure (${agent})`}
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg max-h-[85vh] overflow-y-auto mx-auto rounded-t-[28px] bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-4 shadow-2xl">
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowConfigure(false)}
                  aria-label="Back"
                  className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <h2 className="text-base font-semibold text-[#f4f3ee]">Configure ({agent})</h2>
              </div>
              <button
                type="button"
                aria-label="Close configure"
                onClick={() => setShowConfigure(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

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
                <div className="max-h-40 overflow-y-auto divide-y divide-white/[0.04] rounded-xl border border-white/[0.06]">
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
                          className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.03]"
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
                  <div className="max-h-44 overflow-y-auto rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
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
                    <div className="max-h-40 overflow-y-auto rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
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

            <button
              type="button"
              onClick={() => setShowConfigure(false)}
              className="w-full rounded-full bg-[#d97757] hover:bg-[#e08364] py-3 text-sm font-semibold text-white transition-all"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
