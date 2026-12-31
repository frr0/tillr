import { isWorktree, projectNameOf } from '../projectName';
import { WorktreeBadge } from './WorktreeBadge';
import type { ActionFeedback } from '../schedules/scheduleFormat';
import { FeedbackBanner } from './schedules/FeedbackBanner';
import { useState } from 'react';
import type { ConversationSummary, ScheduleJob } from '@tillr/shared';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
  Zap,
} from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { agentMeta } from '../agents';
import { TillrWordmark } from './TillrLogo';
import { splitAutomated } from '../chatGroups';
import {
  formatScheduleSubtitle,
  isActiveScheduleStatus,
  scheduleStatusDotClass,
} from '../schedules/scheduleFormat';

export interface ChatsDrawerProps {
  open: boolean;
  conversations: ConversationSummary[];
  activeConversationId?: string;
  unreadConversationIds?: Set<string>;
  loading: boolean;
  error?: string | null;
  scheduleFeedback?: ActionFeedback | null;
  onDismissScheduleFeedback?: () => void;
  onClose: () => void;
  onNewChat: () => void;
  onOpenConversation: (conv: ConversationSummary) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
  schedules?: ScheduleJob[];
  onOpenSchedules?: () => void;
  onCreateSchedule?: () => void;
  onSelectSchedule?: (job: ScheduleJob) => void;
  onRunScheduleNow?: (job: ScheduleJob) => void;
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
  scheduleFeedback,
  onDismissScheduleFeedback,
  onClose,
  onNewChat,
  onOpenConversation,
  onRefresh,
  onOpenSettings,
  schedules,
  onOpenSchedules,
  onCreateSchedule,
  onSelectSchedule,
  onRunScheduleNow,
}: ChatsDrawerProps) {
  const [query, setQuery] = useState('');
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [showAutomated, setShowAutomated] = useState(false);
  const [showAllAutomated, setShowAllAutomated] = useState(false);
  const [schedulesExpanded, setSchedulesExpanded] = useState(true);

  const showSchedulesSection = Boolean(onOpenSchedules || (schedules && schedules.length > 0));
  const activeSchedules = (schedules ?? []).filter((job) => isActiveScheduleStatus(job.status));
  const totalSchedules = schedules?.length ?? 0;

  const q = query.trim().toLowerCase();
  const isFiltering = Boolean(q);
  const matched = conversations.filter((c) => {
    if (!q) return true;
    return [c.title, c.cwd, c.projectCwd].some((value) => value?.toLowerCase().includes(q));
  });

  const { normal, automated } = splitAutomated(matched, activeConversationId);
  const RECENT_LIMIT = 15;
  const visible = isFiltering || showAllHistory ? normal : normal.slice(0, RECENT_LIMIT);
  const hiddenCount = normal.length - visible.length;
  // A search still reaches automated chats: the group opens by itself while a query is typed.
  const automatedOpen = showAutomated || Boolean(q);
  const automatedVisible = showAllAutomated ? automated : automated.slice(0, RECENT_LIMIT);
  const automatedHidden = automated.length - automatedVisible.length;

  const renderRow = (conv: ConversationSummary) => {
    const isActive = Boolean(activeConversationId && activeConversationId === conv.id);
    const projectName = conv.cwd ? projectNameOf(conv) : '';
    const worktree = isWorktree(conv);
    const relTime = formatRelativeTime(conv.updatedAt);
    const details = [agentMeta(conv.agent).label, projectName, relTime]
      .filter(Boolean)
      .join(' \u00b7 ');
    const descId = `chat-row-desc-${conv.agent}-${conv.id}`;
    return (
      <button
        key={`${conv.agent}-${conv.id}`}
        type="button"
        title={details}
        aria-describedby={descId}
        onClick={() => {
          onClose();
          onOpenConversation(conv);
        }}
        className={`w-full min-h-10 flex items-center gap-2.5 text-left rounded-full px-2 py-1.5 transition-colors active:bg-elevated ${
          isActive ? 'bg-accent-soft' : 'hover:bg-elevated'
        }`}
      >
        <span
          data-testid="chat-row-agent-icon"
          data-agent={conv.agent}
          className={`w-5 h-5 shrink-0 flex items-center justify-center ${agentMeta(conv.agent).text}`}
        >
          <AgentIcon agent={conv.agent} className="w-4 h-4" />
        </span>
        <span
          className={`flex-1 min-w-0 overflow-hidden whitespace-nowrap text-sm leading-snug ${
            isActive ? 'text-primary' : 'text-body'
          }`}
          style={{
            WebkitMaskImage: 'linear-gradient(to right, #000 calc(100% - 28px), transparent)',
            maskImage: 'linear-gradient(to right, #000 calc(100% - 28px), transparent)',
          }}
        >
          {conv.title}
        </span>
        {worktree && <WorktreeBadge />}
        <span id={descId} className="sr-only">
          {details}
        </span>
        {(unreadConversationIds?.has(conv.id) || conv.running || Boolean(conv.runningSubagents) || Boolean(conv.backgroundTasks)) && (
          <span className="flex items-center gap-1.5 shrink-0">
            {unreadConversationIds?.has(conv.id) && (
              <span
                role="img"
                aria-label="Unread response"
                className="w-2 h-2 rounded-full bg-accent"
              />
            )}
            {(conv.running || Boolean(conv.runningSubagents)) && (
              <span
                role="img"
                aria-label={
                  conv.runningSubagents
                    ? `Running, ${conv.runningSubagents} ${conv.runningSubagents === 1 ? 'subagent' : 'subagents'}`
                    : 'Running'
                }
                className="flex items-center gap-1"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
                {conv.runningSubagents ? (
                  <span className="text-[10px] leading-none text-success tabular-nums">
                    {conv.runningSubagents}
                  </span>
                ) : null}
              </span>
            )}
            {!conv.running && !conv.runningSubagents && Boolean(conv.backgroundTasks) && (
              <span
                role="img"
                aria-label={`Waiting on ${conv.backgroundTasks} background ${conv.backgroundTasks === 1 ? 'task' : 'tasks'}`}
                className="w-1.5 h-1.5 rounded-full bg-warning"
              />
            )}
          </span>
        )}
      </button>
    );
  };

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
        className={`fixed inset-y-0 left-0 z-50 w-[86vw] max-w-[340px] flex flex-col bg-sidebar border-r border-default shadow-2xl shadow-black/70 safe-top safe-bottom transition-transform duration-200 ease-out ${
          open ? 'translate-x-0' : '-translate-x-full pointer-events-none'
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-default">
          <button
            type="button"
            onClick={() => {
              onNewChat();
              onClose();
            }}
            aria-label="Home"
            className="flex items-center gap-2.5 rounded-full pr-2 py-0.5 active:scale-95 transition-transform"
          >
            <TillrWordmark className="text-lg leading-none" />
          </button>

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={onRefresh}
              aria-label="Refresh chats"
              className="w-8 h-8 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-body' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              aria-label="Settings"
              className="w-8 h-8 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <Settings className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close chats"
              className="w-8 h-8 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="px-3 pt-3 pb-2 space-y-2.5">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-dim absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search chats or projects..."
                className="w-full rounded-full bg-base border border-default pl-9 pr-3 py-2 text-xs text-primary placeholder:text-dim focus:outline-none focus:border-strong transition-colors"
              />
            </div>
            <button
              type="button"
              aria-label="New chat"
              title="New chat"
              onClick={() => {
                onNewChat();
                onClose();
              }}
              className="w-9 h-9 shrink-0 inline-flex items-center justify-center rounded-full bg-accent hover:bg-accent-hover active:scale-95 text-on-accent transition-all"
            >
              <Plus className="w-4 h-4 stroke-[2.5]" />
            </button>
          </div>
        </div>

        {error && (
          <div className="mx-3 mb-2 rounded-box bg-danger/12 border border-danger/25 px-3 py-2 text-[11px] text-danger">
            {error}
          </div>
        )}

        {scheduleFeedback && (
          <div className="mx-3 mb-2">
            <FeedbackBanner feedback={scheduleFeedback} onDismiss={() => onDismissScheduleFeedback?.()} />
          </div>
        )}

        {showSchedulesSection && (
          <div className="mx-2.5 mb-1 pb-2 border-b border-default space-y-1">
            <div className="flex items-center justify-between gap-1">
              <button
                type="button"
                aria-expanded={schedulesExpanded}
                onClick={() => setSchedulesExpanded((v) => !v)}
                className="flex-1 min-h-9 flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted hover:text-body hover:bg-elevated transition-colors"
              >
                {schedulesExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                )}
                <CalendarClock className="w-3.5 h-3.5 text-muted shrink-0" />
                <span>Schedules</span>
                {activeSchedules.length > 0 && (
                  <span
                    aria-label={`${activeSchedules.length} active schedules`}
                    className="ml-1 inline-flex items-center justify-center rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-primary tabular-nums"
                  >
                    {activeSchedules.length}
                  </span>
                )}
              </button>
              {onCreateSchedule && (
                <button
                  type="button"
                  aria-label="New schedule"
                  title="New schedule"
                  onClick={() => {
                    onClose();
                    onCreateSchedule();
                  }}
                  className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
                >
                  <Plus className="w-4 h-4" />
                </button>
              )}
            </div>

            {schedulesExpanded && (
              <div className="space-y-0.5">
                {activeSchedules.length === 0 ? (
                  <p className="px-2 py-1 text-[11px] text-dim">No active schedules</p>
                ) : (
                  activeSchedules.slice(0, 5).map((job) => (
                    <div
                      key={job.id}
                      className="flex items-center gap-1 rounded-box hover:bg-elevated transition-colors pr-1"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onSelectSchedule?.(job);
                        }}
                        className="flex-1 min-w-0 min-h-10 flex items-center gap-2 text-left px-2 py-1.5"
                      >
                        <span
                          aria-hidden="true"
                          className={`w-2 h-2 rounded-full shrink-0 ${scheduleStatusDotClass(job.status)}`}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium text-body truncate">
                            {job.name}
                          </span>
                          <span className="block text-[10px] text-dim truncate">
                            {formatScheduleSubtitle(job)}
                          </span>
                        </span>
                      </button>
                      {onRunScheduleNow && (
                        <button
                          type="button"
                          aria-label={`Run ${job.name} now`}
                          title="Run now"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRunScheduleNow(job);
                          }}
                          className="w-9 h-9 shrink-0 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
                        >
                          <Zap className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  ))
                )}

                {onOpenSchedules && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSchedules();
                    }}
                    className="w-full min-h-9 flex items-center justify-between gap-2 rounded-full px-2 py-1 text-[11px] font-medium text-accent hover:bg-elevated transition-colors"
                  >
                    <span>View all schedules →</span>
                    {totalSchedules > 0 && (
                      <span className="text-[10px] text-dim tabular-nums">
                        {totalSchedules}
                      </span>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-2.5 pt-1 pb-4 space-y-0.5">
          {visible.length === 0 && automated.length === 0 ? (
            <div className="text-center py-14 px-3 space-y-1.5">
              <p className="text-muted text-xs font-medium">
                {loading ? 'Loading chats...' : 'No chats found'}
              </p>
              {!loading && (
                <p className="text-dim text-[11px]">Start a new chat from the home page.</p>
              )}
            </div>
          ) : (
            visible.map(renderRow)
          )}

          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAllHistory(true)}
              className="w-full py-2 rounded-full bg-elevated hover:bg-accent-soft border border-default text-[11px] font-medium text-muted transition-colors"
            >
              Show older ({hiddenCount} more)
            </button>
          )}

          {automated.length > 0 && (
            <div className="pt-2 mt-2 border-t border-default space-y-0.5">
              <button
                type="button"
                aria-expanded={automatedOpen}
                // While a search forces the group open, toggling would only change the state kept after it.
                onClick={() => {
                  if (!q) setShowAutomated((v) => !v);
                }}
                className="w-full flex items-center gap-1.5 rounded-full px-2 py-1.5 text-[11px] font-medium text-dim hover:text-body hover:bg-elevated transition-colors"
              >
                {automatedOpen ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                Automated ({automated.length})
              </button>
              {automatedOpen && automatedVisible.map(renderRow)}
              {automatedOpen && automatedHidden > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAllAutomated(true)}
                  className="w-full py-2 rounded-full bg-elevated hover:bg-accent-soft border border-default text-[11px] font-medium text-muted transition-colors"
                >
                  Show older ({automatedHidden} more)
                </button>
              )}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
