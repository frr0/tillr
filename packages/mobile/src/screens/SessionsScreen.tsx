import { isWorktree, projectNameOf } from '../projectName';
import { WorktreeBadge } from '../components/WorktreeBadge';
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
} from '@tillr/shared';
import { Plus, RefreshCw, Settings, Folder, Search } from 'lucide-react';
import { AgentIcon } from '../components/AgentIcon';
import { AGENT_ORDER, agentMeta } from '../agents';
import { NewChatSheet } from '../components/NewChatSheet';
import { HomeQuotaBar } from '../components/QuotaStrip';
import { TillrWordmark } from '../components/TillrLogo';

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
  const [query, setQuery] = useState('');
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [internalSheet, setInternalSheet] = useState(false);
  const showNewSheet = controlledSheet ?? internalSheet;
  const setShowNewSheet = onShowNewSheetChange ?? setInternalSheet;

  const q = query.trim().toLowerCase();
  const isFiltering = Boolean(q || filter !== 'all');
  const matched = conversations.filter((c) => {
    if (filter !== 'all' && c.agent !== filter) return false;
    if (!q) return true;
    return [c.title, c.cwd, c.projectCwd].some((value) => value?.toLowerCase().includes(q));
  });

  const RECENT_LIMIT = 15;
  const visible = isFiltering || showAllHistory ? matched : matched.slice(0, RECENT_LIMIT);
  const hiddenCount = matched.length - visible.length;

  return (
    <div className="h-full flex flex-col bg-base safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-default bg-base/90 backdrop-blur-md">
        <div className="shrink-0">
          <h1 className="text-[22px] leading-none">
            <TillrWordmark />
          </h1>
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <HomeQuotaBar quota={quota} />
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh"
              className="w-8 h-8 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-body' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Settings"
              className="w-8 h-8 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <div className="px-4 pt-3 pb-2 space-y-2.5">
        <div className="relative">
          <Search className="w-4 h-4 text-dim absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats or projects..."
            className="w-full rounded-full bg-surface border border-default pl-10 pr-4 py-2.5 text-sm text-primary placeholder:text-dim focus:outline-none focus:border-strong transition-colors"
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
                      ? 'bg-accent text-on-accent'
                      : agentMeta(chip).chipActive
                    : 'bg-surface text-muted border border-default hover:text-body'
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
        </div>
      </div>

      {error && (
        <div className="mx-4 mb-2 rounded-full bg-danger/12 border border-danger/25 px-3.5 py-2.5 text-xs text-danger">
          {error}
        </div>
      )}

      <main className="flex-1 overflow-y-auto px-4 pt-1 pb-28 space-y-2.5">
        {visible.length === 0 ? (
          <div className="text-center py-20 space-y-2">
            <p className="text-muted text-sm font-medium">
              {loading ? 'Loading sessions...' : 'No sessions found'}
            </p>
            {!loading && (
              <p className="text-dim text-xs">Tap New Chat to start an agent on your PC.</p>
            )}
          </div>
        ) : (
          visible.map((conv) => (
            <button
              key={`${conv.agent}-${conv.id}`}
              type="button"
              onClick={() => onOpenConversation(conv)}
              className="w-full text-left rounded-card bg-surface hover:bg-elevated active:scale-[0.985] border border-default px-5 py-3.5 transition-all space-y-2"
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
                  <span className="inline-flex items-center gap-1 min-w-0 text-xs text-muted truncate">
                    <Folder className="w-3 h-3 text-dim shrink-0" />
                    <span className="truncate">{projectNameOf(conv) || 'Projects'}</span>
                  </span>
                  {isWorktree(conv) && <WorktreeBadge />}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {unreadConversationIds?.has(conv.id) && (
                    <span
                      aria-label="Unread response"
                      className="w-2 h-2 rounded-full bg-accent"
                    />
                  )}
                  {conv.running || conv.runningSubagents ? (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-success font-medium">
                      <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
                      {conv.runningSubagents
                        ? `Running, ${conv.runningSubagents} ${conv.runningSubagents === 1 ? 'subagent' : 'subagents'}`
                        : 'Running'}
                    </span>
                  ) : conv.backgroundTasks ? (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-warning font-medium">
                      <span className="w-1.5 h-1.5 rounded-full bg-warning" />
                      {`Waiting on ${conv.backgroundTasks} background ${conv.backgroundTasks === 1 ? 'task' : 'tasks'}`}
                    </span>
                  ) : (
                    <span className="text-[11px] text-dim">{formatRelativeTime(conv.updatedAt)}</span>
                  )}
                </div>
              </div>
              <p className="text-[14px] font-medium leading-snug text-primary line-clamp-2">
                {conv.title}
              </p>
            </button>
          ))
        )}

        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllHistory(true)}
            className="w-full py-2.5 rounded-full bg-surface hover:bg-elevated border border-default text-xs font-medium text-muted transition-colors"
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
          className="inline-flex items-center justify-center gap-2 rounded-full bg-accent hover:bg-accent-hover active:scale-95 h-13 px-5 text-sm font-semibold text-on-accent shadow-xl shadow-black/50 ring-1 ring-(--border-color-default) transition-all"
        >
          <Plus className="w-4 h-4 stroke-[2.5]" />
          <span className="leading-none">New Chat</span>
        </button>
      </div>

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
