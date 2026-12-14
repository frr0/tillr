import { useState } from 'react';
import type { AgentType, ConversationSummary, CreateSessionRequest, ProjectInfo } from '@shellgui/shared';
import { Plus, RefreshCw, Settings, Folder } from 'lucide-react';
import { NewChatSheet } from '../components/NewChatSheet';

interface SessionsScreenProps {
  conversations: ConversationSummary[];
  projects: ProjectInfo[];
  loading: boolean;
  error?: string | null;
  showNewSheet?: boolean;
  onShowNewSheetChange?: (open: boolean) => void;
  onRefresh: () => void;
  onOpenConversation: (conv: ConversationSummary) => void;
  onCreateSession: (req: CreateSessionRequest) => void;
  onOpenSettings: () => void;
}

function projectNameFromCwd(cwd: string): string {
  if (!cwd) return 'workspace';
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function SessionsScreen({
  conversations,
  projects,
  loading,
  error,
  showNewSheet: controlledSheet,
  onShowNewSheetChange,
  onRefresh,
  onOpenConversation,
  onCreateSession,
  onOpenSettings,
}: SessionsScreenProps) {
  const [filter, setFilter] = useState<'all' | AgentType>('all');
  const [internalSheet, setInternalSheet] = useState(false);
  const showNewSheet = controlledSheet ?? internalSheet;
  const setShowNewSheet = onShowNewSheetChange ?? setInternalSheet;

  const visible = conversations.filter((c) => (filter === 'all' ? true : c.agent === filter));

  return (
    <div className="h-full flex flex-col bg-[#141413] safe-top safe-bottom">
      <header className="flex items-center justify-between px-4 py-3.5 border-b border-zinc-800/80">
        <div>
          <h1 className="text-lg font-semibold text-[#f5f4ef]">Sessions</h1>
          <p className="text-xs text-zinc-500">Remote PC agents via Tailscale</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh"
            className="p-2.5 rounded-xl text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label="Settings"
            className="p-2.5 rounded-xl text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      <div className="flex items-center gap-2 px-4 py-3">
        {(['all', 'agy', 'claude'] as const).map((chip) => (
          <button
            key={chip}
            type="button"
            onClick={() => setFilter(chip)}
            className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors ${
              filter === chip
                ? 'bg-amber-600 text-white'
                : 'bg-[#1e1e1c] text-zinc-400 border border-zinc-800'
            }`}
          >
            {chip === 'all' ? 'All' : chip}
          </button>
        ))}
      </div>

      {error && (
        <div className="mx-4 mb-2 rounded-xl bg-red-500/15 border border-red-500/20 px-3.5 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      <main className="flex-1 overflow-y-auto px-4 pb-24 space-y-2.5">
        {visible.length === 0 ? (
          <div className="text-center py-16 text-zinc-500 text-sm">
            {loading ? 'Loading sessions...' : 'No sessions yet. Tap New Chat to start.'}
          </div>
        ) : (
          visible.map((conv) => (
            <button
              key={`${conv.agent}-${conv.id}`}
              type="button"
              onClick={() => onOpenConversation(conv)}
              className="w-full text-left rounded-2xl bg-[#1c1c1a] hover:bg-[#232320] active:scale-[0.99] border border-zinc-800/80 p-3.5 transition-all space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-semibold uppercase tracking-wide ${
                      conv.agent === 'agy'
                        ? 'bg-sky-500/15 text-sky-300'
                        : 'bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {conv.agent}
                  </span>
                  <span className="inline-flex items-center gap-1 text-xs text-zinc-400">
                    <Folder className="w-3 h-3" />
                    {projectNameFromCwd(conv.cwd)}
                  </span>
                </div>
                {conv.running && (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                    Running
                  </span>
                )}
              </div>
              <p className="text-sm font-medium text-[#f5f4ef] line-clamp-2">{conv.title}</p>
            </button>
          ))
        )}
      </main>

      <button
        type="button"
        onClick={() => setShowNewSheet(true)}
        className="fixed bottom-6 right-5 safe-bottom inline-flex items-center gap-2 rounded-2xl bg-amber-600 hover:bg-amber-500 active:scale-95 px-5 py-3.5 text-sm font-semibold text-white shadow-lg shadow-black/40 transition-all"
      >
        <Plus className="w-4 h-4" />
        New Chat
      </button>

      {showNewSheet && (
        <NewChatSheet
          projects={projects}
          onClose={() => setShowNewSheet(false)}
          onCreate={(req) => {
            setShowNewSheet(false);
            onCreateSession(req);
          }}
        />
      )}
    </div>
  );
}
