import { useEffect, useState } from 'react';
import type { AgentType, ClaudePermissionMode, CreateSessionRequest, ProjectInfo } from '@shellgui/shared';
import { X, Folder, FolderPlus, Search, Sparkles, Terminal, Check } from 'lucide-react';

interface NewChatSheetProps {
  projects: ProjectInfo[];
  onClose: () => void;
  onCreate: (req: CreateSessionRequest) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
}

export function NewChatSheet({
  projects,
  onClose,
  onCreate,
  onCreateProject,
}: NewChatSheetProps) {
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(projects[0]?.path ?? '');
  const [folderQuery, setFolderQuery] = useState('');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);

  useEffect(() => {
    if (!cwd && projects[0]?.path) {
      setCwd(projects[0].path);
    }
  }, [cwd, projects]);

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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const targetCwd = cwd.trim() || filteredProjects[0]?.path || '';
    if (!targetCwd) return;
    onCreate({
      agent,
      cwd: targetCwd,
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    });
  };

  return (
    <div
      role="dialog"
      aria-label="New Agent Session"
      className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
    >
      <div className="w-full max-w-lg mx-auto rounded-t-3xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-4 shadow-2xl">
        <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-[#f4f3ee]">New Agent Session</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-9 h-9 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-2">Agent</label>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setAgent('agy')}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium border transition-colors ${
                  agent === 'agy'
                    ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
                    : 'bg-[#171715] border-white/[0.08] text-zinc-400'
                }`}
              >
                <Sparkles className="w-4 h-4" />
                agy
              </button>
              <button
                type="button"
                onClick={() => setAgent('claude')}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium border transition-colors ${
                  agent === 'claude'
                    ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
                    : 'bg-[#171715] border-white/[0.08] text-zinc-400'
                }`}
              >
                <Terminal className="w-4 h-4" />
                claude
              </button>
            </div>
          </div>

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
            className="w-full rounded-2xl bg-[#d97757] hover:bg-[#e08364] active:scale-[0.99] py-3.5 text-sm font-semibold text-white transition-all"
          >
            Start Chat
          </button>
        </form>
      </div>
    </div>
  );
}
