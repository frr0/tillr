import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateSessionRequest,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  ProjectInfo,
  ToggleExtensionRequest,
} from '@shellgui/shared';
import { X, Folder, FolderPlus, Search, Check, ChevronLeft, ChevronDown } from 'lucide-react';
import { AgentIcon } from './AgentIcon';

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

interface NewChatSheetProps {
  projects: ProjectInfo[];
  onClose: () => void;
  onCreate: (req: CreateSessionRequest) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onGetExtensions?: (agent: AgentType) => Promise<ExtensionsResponse>;
  onToggleExtension?: (req: ToggleExtensionRequest) => Promise<ExtensionsResponse>;
}

export function NewChatSheet({
  projects,
  onClose,
  onCreate,
  onCreateProject,
  onListModels,
  onGetExtensions,
  onToggleExtension,
}: NewChatSheetProps) {
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(projects[0]?.path ?? '');
  const [folderQuery, setFolderQuery] = useState('');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [selectedModels, setSelectedModels] = useState<Partial<Record<AgentType, string>>>({});
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<AgentType, ModelsResponse>>>({});
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [preset, setPreset] = useState<LaunchPreset>('full');
  const [effort, setEffort] = useState<EffortLevel | undefined>(undefined);
  const [disableSkills, setDisableSkills] = useState(false);
  const [safeMode, setSafeMode] = useState(false);
  const [mcpMode, setMcpMode] = useState<McpMode>('default');
  const [customMcps, setCustomMcps] = useState<string[]>([]);
  const [showConfigure, setShowConfigure] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [loadingExt, setLoadingExt] = useState(false);
  const [togglingExtId, setTogglingExtId] = useState<string | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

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

  const mcpSummary =
    mcpMode === 'default' ? 'Default' : mcpMode === 'none' ? 'Off' : `${customMcps.length} sel`;

  const q = folderQuery.trim().toLowerCase();
  const filteredProjects = q
    ? projects.filter((p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
    : projects;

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
  const agentModels = modelsByAgent[agent];
  const selectedModelLabel = selectedModel
    ? (agentModels?.models.find((m) => m.value === selectedModel)?.label ?? selectedModel)
    : 'Default model (auto)';
  const modelGroups = [...new Set(agentModels?.models.map((m) => m.group))];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const targetCwd = cwd.trim() || filteredProjects[0]?.path || '';
    if (!targetCwd) return;
    const req: CreateSessionRequest = {
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    };
    if (selectedModel) req.model = selectedModel;
    if (effort) req.effort = effort;
    if (disableSkills) req.disableSkills = true;
    if (safeMode) req.safeMode = true;
    if (mcpMode === 'none') {
      req.enabledMcps = [];
    } else if (mcpMode === 'custom') {
      req.enabledMcps = [...customMcps].sort();
    }
    onCreate(req);
  };

  const pillClass = (active: boolean) =>
    `px-2.5 py-1.5 rounded-lg text-[11px] font-medium border text-center transition-colors ${
      active
        ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
        : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
    }`;

  return (
    <div
      role="dialog"
      aria-label="New Agent Session"
      className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
    >
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto rounded-t-2xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-4 shadow-2xl">
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {(showConfigure || showModelPicker) && (
              <button
                type="button"
                onClick={() => {
                  setShowConfigure(false);
                  setShowModelPicker(false);
                }}
                aria-label="Back to session options"
                className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
            <h2 className="text-lg font-semibold text-[#f4f3ee]">
              {showConfigure
                ? `Configure (${agent})`
                : showModelPicker
                  ? `Select Model (${agent})`
                  : 'New Agent Session'}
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

        {showConfigure ? (
          <div className="space-y-4">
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
                  <p className="text-xs font-medium text-zinc-400">Global MCP Servers ({extensions.mcps.length})</p>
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
                            <p className="text-xs font-medium text-zinc-200 truncate">{item.name}</p>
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
                    <p className="text-xs font-medium text-zinc-400">Plugins ({extensions.plugins.length})</p>
                    <div className="max-h-40 overflow-y-auto rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                      {extensions.plugins.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-zinc-200 truncate">{item.name}</p>
                            {item.summary && (
                              <p className="text-[11px] text-zinc-500 truncate">{item.summary}</p>
                            )}
                          </div>
                          {onToggleExtension && (
                            <button
                              type="button"
                              disabled={togglingExtId === `plugin:${item.id}`}
                              onClick={() => handleToggleGlobalExt('plugin', item.id, !item.enabled)}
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
              className="w-full rounded-xl bg-[#d97757] hover:bg-[#e08364] py-3 text-sm font-semibold text-white transition-all"
            >
              Done
            </button>
          </div>
        ) : showModelPicker ? (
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
                    <div className="rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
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
        ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-2">Agent</label>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                aria-label="agy"
                onClick={() => setAgent('agy')}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium border transition-colors ${
                  agent === 'agy'
                    ? 'bg-sky-500/15 border-sky-400/60 text-sky-300'
                    : 'bg-[#171715] border-white/[0.08] text-zinc-400'
                }`}
              >
                <AgentIcon agent="agy" className="w-4 h-4" />
                Antigravity
              </button>
              <button
                type="button"
                aria-label="claude"
                onClick={() => setAgent('claude')}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium border transition-colors ${
                  agent === 'claude'
                    ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
                    : 'bg-[#171715] border-white/[0.08] text-zinc-400'
                }`}
              >
                <AgentIcon agent="claude" className="w-4 h-4" />
                Claude Code
              </button>
            </div>
          </div>

          {onListModels && (
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-2">Model</label>
              <button
                type="button"
                aria-label={`Model: ${selectedModelLabel}`}
                onClick={() => setShowModelPicker(true)}
                className={`w-full flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-sm border transition-colors ${
                  selectedModel
                    ? 'bg-[#d97757]/12 border-[#d97757]/60 text-[#f4f3ee]'
                    : 'bg-[#171715] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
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
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#e8967a] hover:text-[#f0a88f]"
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
                    className="w-full rounded-xl bg-[#171715] border border-white/[0.08] pl-10 pr-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60"
                  />
                </div>
                <div className="max-h-44 overflow-y-auto rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                  {filteredProjects.length === 0 ? (
                    <div className="px-3.5 py-3 text-center space-y-2">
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
                          onClick={() => setCwd(p.path)}
                          className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left text-sm transition-colors ${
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

          <div className="rounded-xl bg-[#171715] border border-white/[0.06] p-3 space-y-2.5">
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
                {preset === 'custom' && (
                  <span className={pillClass(true)}>Custom</span>
                )}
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
          </div>

          {agent === 'claude' && (
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-2">Claude Mode</label>
              <div className="grid grid-cols-3 gap-2">
                {(['auto', 'bypassPermissions', 'plan'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setPermissionMode(mode)}
                    className={`rounded-xl py-2.5 text-xs font-medium border transition-colors ${
                      permissionMode === mode
                        ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
                        : 'bg-[#171715] border-white/[0.08] text-zinc-400'
                    }`}
                  >
                    {mode === 'bypassPermissions' ? 'bypass' : mode}
                  </button>
                ))}
              </div>
            </div>
          )}

          {agent === 'agy' && (
            <p className="text-xs text-zinc-500">
              Runs with <code className="text-zinc-300">--sandbox --dangerously-skip-permissions</code>
            </p>
          )}

          <button
            type="submit"
            className="w-full rounded-xl bg-[#d97757] hover:bg-[#e08364] active:scale-[0.99] py-3.5 text-sm font-semibold text-white transition-all"
          >
            Start Chat
          </button>
        </form>
        )}
      </div>
    </div>
  );
}
