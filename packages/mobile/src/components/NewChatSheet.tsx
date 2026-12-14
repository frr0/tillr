import { useEffect, useState } from 'react';
import type { AgentType, ClaudePermissionMode, CreateSessionRequest, ProjectInfo } from '@shellgui/shared';
import { X, Folder, Sparkles, Terminal } from 'lucide-react';

interface NewChatSheetProps {
  projects: ProjectInfo[];
  onClose: () => void;
  onCreate: (req: CreateSessionRequest) => void;
}

export function NewChatSheet({ projects, onClose, onCreate }: NewChatSheetProps) {
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(projects[0]?.path ?? '');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');

  useEffect(() => {
    if (!cwd && projects[0]?.path) {
      setCwd(projects[0].path);
    }
  }, [cwd, projects]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd.trim()) return;
    onCreate({
      agent,
      cwd: cwd.trim(),
      permissionMode: agent === 'claude' ? permissionMode : undefined,
    });
  };

  return (
    <div
      role="dialog"
      aria-label="New Agent Session"
      className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
    >
      <div className="w-full max-w-lg mx-auto rounded-t-3xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-5 shadow-2xl">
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
                    ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                    : 'bg-[#141413] border-zinc-800 text-zinc-400'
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
                    ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                    : 'bg-[#141413] border-zinc-800 text-zinc-400'
                }`}
              >
                <Terminal className="w-4 h-4" />
                claude
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-2">Project Folder</label>
            {projects.length > 0 ? (
              <div className="relative">
                <Folder className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <select
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  className="w-full rounded-xl bg-[#141413] border border-zinc-800 pl-10 pr-4 py-3 text-sm text-zinc-100 focus:outline-none focus:border-amber-500/60"
                >
                  {projects.map((p) => (
                    <option key={p.path} value={p.path}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <input
                type="text"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/home/francesco/Progetti/..."
                className="w-full rounded-xl bg-[#141413] border border-zinc-800 px-3.5 py-3 text-sm text-zinc-100"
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
                        ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                        : 'bg-[#141413] border-zinc-800 text-zinc-400'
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
