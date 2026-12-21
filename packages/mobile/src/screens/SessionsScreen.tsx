import { useState } from 'react';
import type {
  AgentType,
  ConversationSummary,
  CreateSessionRequest,
  ExtensionsResponse,
  ModelsResponse,
  NativeBillingMode,
  NativeConfigInfo,
  ProjectInfo,
  ProviderKeysResponse,
  QuotaResponse,
  ToggleExtensionRequest,
} from '@shellgui/shared';
import { Plus, RefreshCw, Settings, Folder, Search, ChevronDown, Check, X } from 'lucide-react';
import { AgentIcon } from '../components/AgentIcon';
import { AGENT_ORDER, agentMeta } from '../agents';
import { NewChatSheet } from '../components/NewChatSheet';
import { HomeQuotaBar } from '../components/QuotaStrip';
import { HelmWordmark } from '../components/HelmLogo';

interface SessionsScreenProps {
  conversations: ConversationSummary[];
  projects: ProjectInfo[];
  generalDir?: string;
  onTogglePin?: (path: string, pinned: boolean) => Promise<void>;
  quota?: QuotaResponse | null;
  unreadConversationIds?: Set<string>;
  loading: boolean;
  error?: string | null;
  showNewSheet?: boolean;
  onShowNewSheetChange?: (open: boolean) => void;
  onRefresh: () => void;
  onOpenConversation: (conv: ConversationSummary) => void;
  onCreateSession: (req: CreateSessionRequest) => void;
  onCreateProject?: (name: string) => Promise<ProjectInfo>;
  onListModels?: (
    agent: AgentType,
    opts?: { billingMode?: NativeBillingMode },
  ) => Promise<ModelsResponse>;
  onGetNativeConfig?: () => Promise<NativeConfigInfo>;
  onGetProviderKeys?: () => Promise<ProviderKeysResponse>;
  onGetExtensions?: (agent: AgentType) => Promise<ExtensionsResponse>;
  onToggleExtension?: (req: ToggleExtensionRequest) => Promise<ExtensionsResponse>;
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

export function SessionsScreen({
  conversations,
  projects,
  generalDir,
  onTogglePin,
  quota = null,
  unreadConversationIds,
  loading,
  error,
  showNewSheet: controlledSheet,
  onShowNewSheetChange,
  onRefresh,
  onOpenConversation,
  onCreateSession,
  onCreateProject,
  onListModels,
  onGetNativeConfig,
  onGetProviderKeys,
  onGetExtensions,
  onToggleExtension,
  onOpenSettings,
}: SessionsScreenProps) {
  const [filter, setFilter] = useState<'all' | AgentType>('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [projectSearch, setProjectSearch] = useState('');
  const [query, setQuery] = useState('');
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [internalSheet, setInternalSheet] = useState(false);
  const showNewSheet = controlledSheet ?? internalSheet;
  const setShowNewSheet = onShowNewSheetChange ?? setInternalSheet;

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
    <div className="h-full flex flex-col bg-[#0a0a0b] safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-white/[0.06] bg-[#0a0a0b]/90 backdrop-blur-md">
        <div className="shrink-0">
          <h1 className="text-[22px] leading-none">
            <HelmWordmark />
          </h1>
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <HomeQuotaBar quota={quota} />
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
              onClick={onOpenSettings}
              aria-label="Settings"
              className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <div className="px-4 pt-3 pb-2 space-y-2.5">
        <div className="relative">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats or projects..."
            className="w-full rounded-full bg-[#17171a] border border-white/[0.06] pl-10 pr-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.2] transition-colors"
          />
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 shrink-0">
            {(['all', ...AGENT_ORDER] as const).map((chip) => (
              <button
                key={chip}
                type="button"
                aria-label={chip === 'all' ? 'All' : chip}
                title={chip === 'all' ? 'All' : agentMeta(chip).label}
                onClick={() => setFilter(chip)}
                className={`inline-flex items-center justify-center px-3 py-1.5 rounded-full text-xs font-medium transition-all ${
                  filter === chip
                    ? chip === 'all'
                      ? 'bg-zinc-100 text-[#0a0a0b] shadow-sm shadow-black/30'
                      : agentMeta(chip).chipActive
                    : 'bg-[#17171a] text-zinc-400 border border-white/[0.06] hover:text-zinc-200'
                }`}
              >
                {chip === 'all' ? (
                  'All'
                ) : (
                  <AgentIcon
                    agent={chip}
                    className={`w-3.5 h-3.5 ${agentMeta(chip).text}`}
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
            className={`ml-auto inline-flex items-center gap-1.5 min-w-0 max-w-[170px] rounded-full px-3 py-1.5 text-xs font-medium border transition-colors ${
              projectFilter
                ? 'bg-white/[0.1] border-white/[0.2] text-zinc-100'
                : 'bg-[#17171a] border-white/[0.06] text-zinc-300 hover:text-zinc-100'
            }`}
          >
            <Folder className="w-3.5 h-3.5 shrink-0 opacity-80" />
            <span className="truncate">{projectFilter || 'All projects'}</span>
            <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-4 mb-2 rounded-full bg-red-500/12 border border-red-500/25 px-3.5 py-2.5 text-xs text-red-300">
          {error}
        </div>
      )}

      <main className="flex-1 overflow-y-auto px-4 pt-1 pb-28 space-y-2.5">
        {visible.length === 0 ? (
          <div className="text-center py-20 space-y-2">
            <p className="text-zinc-400 text-sm font-medium">
              {loading ? 'Loading sessions...' : 'No sessions found'}
            </p>
            {!loading && (
              <p className="text-zinc-600 text-xs">Tap New Chat to start an agent on your PC.</p>
            )}
          </div>
        ) : (
          visible.map((conv) => (
            <button
              key={`${conv.agent}-${conv.id}`}
              type="button"
              onClick={() => onOpenConversation(conv)}
              className="w-full text-left rounded-[28px] bg-[#17171a] hover:bg-[#222226] active:scale-[0.985] border border-white/[0.06] px-5 py-3.5 transition-all space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    aria-label={conv.agent}
                    title={agentMeta(conv.agent).label}
                    className={`inline-flex items-center justify-center shrink-0 ${agentMeta(conv.agent).text}`}
                  >
                    <AgentIcon agent={conv.agent} className="w-4 h-4" />
                  </span>
                  <span className="inline-flex items-center gap-1 text-xs text-zinc-400 truncate">
                    <Folder className="w-3 h-3 text-zinc-500 shrink-0" />
                    <span className="truncate">{projectNameFromCwd(conv.cwd)}</span>
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {unreadConversationIds?.has(conv.id) && (
                    <span
                      aria-label="Unread response"
                      className="w-2 h-2 rounded-full bg-zinc-200 shadow-sm shadow-black/30"
                    />
                  )}
                  {conv.running || conv.runningSubagents ? (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                      {conv.runningSubagents
                        ? `Running, ${conv.runningSubagents} ${conv.runningSubagents === 1 ? 'subagent' : 'subagents'}`
                        : 'Running'}
                    </span>
                  ) : (
                    <span className="text-[11px] text-zinc-500">{formatRelativeTime(conv.updatedAt)}</span>
                  )}
                </div>
              </div>
              <p className="text-[14px] font-medium leading-snug text-[#f4f4f5] line-clamp-2">
                {conv.title}
              </p>
            </button>
          ))
        )}

        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllHistory(true)}
            className="w-full py-2.5 rounded-full bg-[#17171a] hover:bg-[#222226] border border-white/[0.06] text-xs font-medium text-zinc-400 transition-colors"
          >
            Show older ({hiddenCount} more)
          </button>
        )}
      </main>

      <div
        className="fixed right-5 z-30"
        style={{ bottom: 'calc(1.25rem + env(safe-area-inset-bottom, 0px))' }}
      >
        <button
          type="button"
          onClick={() => setShowNewSheet(true)}
          className="inline-flex items-center justify-center gap-2 rounded-full bg-zinc-100 hover:bg-white active:scale-95 h-13 px-5 text-sm font-semibold text-[#0a0a0b] shadow-xl shadow-black/50 ring-1 ring-white/10 transition-all"
        >
          <Plus className="w-4 h-4 stroke-[2.5]" />
          <span className="leading-none">New Chat</span>
        </button>
      </div>

      {showProjectPicker && (
        <div
          role="dialog"
          aria-label="Filter by project"
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-[28px] bg-[#17171a] border-t border-white/[0.08] px-5 pt-3 pb-6 safe-bottom space-y-3.5 shadow-2xl">
            <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-[#f4f4f5]">Filter by Project</h2>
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
                className="w-full rounded-full bg-[#0a0a0b] border border-white/[0.08] pl-10 pr-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.2]"
              />
            </div>

            <div className="max-h-64 overflow-y-auto rounded-[24px] bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
              <button
                type="button"
                onClick={() => {
                  setProjectFilter('');
                  setShowProjectPicker(false);
                }}
                className={`w-full flex items-center gap-2.5 px-3.5 py-3 text-left text-sm transition-colors ${
                  projectFilter === ''
                    ? 'bg-white/[0.1] text-[#f4f4f5] font-medium'
                    : 'text-zinc-300 hover:bg-white/[0.03]'
                }`}
              >
                <Folder className={`w-4 h-4 shrink-0 ${projectFilter === '' ? 'text-zinc-300' : 'text-zinc-500'}`} />
                <span className="flex-1">All projects</span>
                {projectFilter === '' && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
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
                          ? 'bg-white/[0.1] text-[#f4f4f5] font-medium'
                          : 'text-zinc-300 hover:bg-white/[0.03]'
                      }`}
                    >
                      <Folder className={`w-4 h-4 shrink-0 ${selected ? 'text-zinc-300' : 'text-zinc-500'}`} />
                      <span className="truncate flex-1">{name}</span>
                      {selected && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {showNewSheet && (
        <NewChatSheet
          projects={projects}
          generalDir={generalDir}
          conversations={conversations}
          onTogglePin={onTogglePin}
          onClose={() => setShowNewSheet(false)}
          onCreateProject={onCreateProject}
          onListModels={onListModels}
          onGetNativeConfig={onGetNativeConfig}
          onGetProviderKeys={onGetProviderKeys}
          onGetExtensions={onGetExtensions}
          onToggleExtension={onToggleExtension}
          onCreate={(req) => {
            setShowNewSheet(false);
            onCreateSession(req);
          }}
        />
      )}
    </div>
  );
}
