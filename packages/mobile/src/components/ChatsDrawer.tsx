import { useState } from 'react';
import type { AgentType, ConversationSummary } from '@shellgui/shared';
import {
  Check,
  ChevronDown,
  Folder,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { HelmLogo } from './HelmLogo';

export interface ChatsDrawerProps {
  open: boolean;
  conversations: ConversationSummary[];
  activeConversationId?: string;
  unreadConversationIds?: Set<string>;
  loading: boolean;
  error?: string | null;
  onClose: () => void;
  onNewChat: () => void;
  onOpenConversation: (conv: ConversationSummary) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

function projectNameFromCwd(cwd: string): string {
  if (!cwd) return 'Progetti';
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d`;
}

export function ChatsDrawer({
  open,
  conversations,
  activeConversationId,
  unreadConversationIds,
  loading,
  error,
  onClose,
  onNewChat,
  onOpenConversation,
  onRefresh,
  onOpenSettings,
}: ChatsDrawerProps) {
  const [filter, setFilter] = useState<'all' | AgentType>('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showAllHistory, setShowAllHistory] = useState(false);

  const availableProjects = Array.from(
    new Set(conversations.map((c) => projectNameFromCwd(c.cwd)).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));

  const q = query.trim().toLowerCase();
  const isFiltering = Boolean(q || projectFilter || filter !== 'all');
  const matched = conversations.filter((c) => {
    if (filter !== 'all' && c.agent !== filter) return false;
    if (projectFilter && projectNameFromCwd(c.cwd) !== projectFilter) return false;
    if (!q) return true;
    return c.title.toLowerCase().includes(q) || c.cwd.toLowerCase().includes(q);
  });

  const RECENT_LIMIT = 15;
  const visible = isFiltering || showAllHistory ? matched : matched.slice(0, RECENT_LIMIT);
  const hiddenCount = matched.length - visible.length;

  return (
    <>
      <div
        aria-hidden={!open}
        onClick={onClose}
        className={`fixed inset-0 z-40 bg-black/60 backdrop-blur-[2px] transition-opacity duration-200 ${
          open ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      />

      <aside
        role="dialog"
        aria-label="Chats"
        aria-hidden={!open}
        className={`fixed inset-y-0 left-0 z-50 w-[86vw] max-w-[340px] flex flex-col bg-[#1b1a18] border-r border-white/[0.08] shadow-2xl shadow-black/70 safe-top safe-bottom transition-transform duration-200 ease-out ${
          open ? 'translate-x-0' : '-translate-x-full pointer-events-none'
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-white/[0.06]">
          <button
            type="button"
            onClick={() => {
              onNewChat();
              onClose();
            }}
            aria-label="Home"
            className="flex items-center gap-2.5 rounded-xl pr-2 py-0.5 active:scale-95 transition-transform"
          >
            <HelmLogo className="w-7 h-7" />
            <span className="text-sm font-semibold text-[#f4f3ee] tracking-tight">Helm</span>
          </button>

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh chats"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-[#d97757]' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              aria-label="Settings"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <Settings className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close chats"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-3 pt-3 pb-2 space-y-2.5">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search chats or projects..."
                className="w-full rounded-full bg-[#141412] border border-white/[0.06] pl-9 pr-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60 transition-colors"
              />
            </div>
            <button
              type="button"
              aria-label="New Chat"
              title="New Chat"
              onClick={() => {
                onNewChat();
                onClose();
              }}
              className="w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-full bg-[#d97757] hover:bg-[#e08364] active:scale-95 text-white shadow-sm shadow-black/30 transition-all"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <div className="flex items-center gap-1 shrink-0">
              {(['all', 'agy', 'claude'] as const).map((chip) => (
                <button
                  key={chip}
                  type="button"
                  aria-label={chip === 'all' ? 'All' : chip}
                  title={chip === 'all' ? 'All' : chip === 'agy' ? 'Antigravity' : 'Claude Code'}
                  onClick={() => setFilter(chip)}
                  className={`inline-flex items-center justify-center px-2.5 py-1 rounded-full text-[11px] font-medium transition-all ${
                    filter === chip
                      ? 'bg-[#d97757] text-white'
                      : 'bg-[#242320] text-zinc-400 border border-white/[0.06] hover:text-zinc-200'
                  }`}
                >
                  {chip === 'all' ? (
                    'All'
                  ) : (
                    <AgentIcon
                      agent={chip}
                      className={`w-3 h-3 ${
                        filter === chip
                          ? 'text-white'
                          : chip === 'agy'
                            ? 'text-sky-300'
                            : 'text-[#e8967a]'
                      }`}
                    />
                  )}
                </button>
              ))}
            </div>

            <button
              type="button"
              aria-label="Filter by project"
              onClick={() => {
                setProjectSearch('');
                setShowProjectPicker(true);
              }}
              className={`ml-auto inline-flex items-center gap-1 min-w-0 max-w-[135px] rounded-full px-2.5 py-1 text-[11px] font-medium border transition-colors ${
                projectFilter
                  ? 'bg-[#d97757]/15 border-[#d97757]/50 text-[#e8967a]'
                  : 'bg-[#242320] border-white/[0.06] text-zinc-300 hover:text-zinc-100'
              }`}
            >
              <Folder className="w-3 h-3 shrink-0 opacity-80" />
              <span className="truncate">{projectFilter || 'All projects'}</span>
              <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
            </button>
          </div>
        </div>

        {error && (
          <div className="mx-3 mb-2 rounded-xl bg-red-500/12 border border-red-500/25 px-3 py-2 text-[11px] text-red-300">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-2.5 pt-1 pb-4 space-y-1.5">
          {visible.length === 0 ? (
            <div className="text-center py-14 px-3 space-y-1.5">
              <p className="text-zinc-400 text-xs font-medium">
                {loading ? 'Loading chats...' : 'No chats found'}
              </p>
              {!loading && (
                <p className="text-zinc-600 text-[11px]">Start a new chat from the home page.</p>
              )}
            </div>
          ) : (
            visible.map((conv) => {
              const isActive = Boolean(activeConversationId && activeConversationId === conv.id);
              return (
                <button
                  key={`${conv.agent}-${conv.id}`}
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenConversation(conv);
                  }}
                  className={`w-full text-left rounded-2xl px-3.5 py-2.5 border transition-all space-y-1.5 active:scale-[0.985] ${
                    isActive
                      ? 'bg-[#d97757]/15 border-[#d97757]/45'
                      : 'bg-[#22211f] hover:bg-[#292825] border-white/[0.05]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        aria-label={conv.agent}
                        title={conv.agent === 'agy' ? 'Antigravity' : 'Claude Code'}
                        className={`inline-flex items-center justify-center shrink-0 ${
                          conv.agent === 'agy' ? 'text-sky-300' : 'text-[#e8967a]'
                        }`}
                      >
                        <AgentIcon agent={conv.agent} className="w-3.5 h-3.5" />
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400 truncate">
                        <Folder className="w-2.5 h-2.5 text-zinc-500 shrink-0" />
                        <span className="truncate">{projectNameFromCwd(conv.cwd)}</span>
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {unreadConversationIds?.has(conv.id) && (
                        <span
                          aria-label="Unread response"
                          className="w-2 h-2 rounded-full bg-[#d97757] shadow-sm shadow-[#d97757]/60"
                        />
                      )}
                      {conv.running ? (
                        <span className="inline-flex items-center gap-1 text-[10px] text-emerald-400 font-medium">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                          Running
                        </span>
                      ) : (
                        <span className="text-[10px] text-zinc-500">
                          {formatRelativeTime(conv.updatedAt)}
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="text-[13px] font-medium leading-snug text-[#f4f3ee] line-clamp-2">
                    {conv.title}
                  </p>
                </button>
              );
            })
          )}

          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAllHistory(true)}
              className="w-full py-2 rounded-xl bg-[#22211f] hover:bg-[#292825] border border-white/[0.06] text-[11px] font-medium text-zinc-400 transition-colors"
            >
              Show older ({hiddenCount} more)
            </button>
          )}
        </div>
      </aside>

      {showProjectPicker && (
        <div
          role="dialog"
          aria-label="Filter by project"
          className="fixed inset-0 z-[60] flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-[28px] bg-[#21201e] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-3.5 shadow-2xl">
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#f4f3ee]">Filter by Project</h2>
              <button
                type="button"
                aria-label="Close project filter"
                onClick={() => setShowProjectPicker(false)}
                className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={projectSearch}
                onChange={(e) => setProjectSearch(e.target.value)}
                placeholder="Search project..."
                className="w-full rounded-full bg-[#171715] border border-white/[0.08] pl-10 pr-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60"
              />
            </div>

            <div className="max-h-64 overflow-y-auto rounded-[24px] bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
              <button
                type="button"
                onClick={() => {
                  setProjectFilter('');
                  setShowProjectPicker(false);
                }}
                className={`w-full flex items-center gap-2.5 px-3.5 py-3 text-left text-sm transition-colors ${
                  projectFilter === ''
                    ? 'bg-[#d97757]/15 text-[#f4f3ee] font-medium'
                    : 'text-zinc-300 hover:bg-white/[0.03]'
                }`}
              >
                <Folder
                  className={`w-4 h-4 shrink-0 ${
                    projectFilter === '' ? 'text-[#d97757]' : 'text-zinc-500'
                  }`}
                />
                <span className="flex-1">All projects</span>
                {projectFilter === '' && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
              </button>

              {availableProjects
                .filter((name) => name.toLowerCase().includes(projectSearch.trim().toLowerCase()))
                .map((name) => {
                  const selected = projectFilter === name;
                  return (
                    <button
                      key={name}
                      type="button"
                      onClick={() => {
                        setProjectFilter(name);
                        setShowProjectPicker(false);
                      }}
                      className={`w-full flex items-center gap-2.5 px-3.5 py-3 text-left text-sm transition-colors ${
                        selected
                          ? 'bg-[#d97757]/15 text-[#f4f3ee] font-medium'
                          : 'text-zinc-300 hover:bg-white/[0.03]'
                      }`}
                    >
                      <Folder
                        className={`w-4 h-4 shrink-0 ${selected ? 'text-[#d97757]' : 'text-zinc-500'}`}
                      />
                      <span className="truncate flex-1">{name}</span>
                      {selected && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
