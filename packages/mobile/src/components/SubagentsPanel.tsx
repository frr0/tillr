import { useEffect, useRef, useState } from 'react';
import type { ActivityKind, ActivityToolSummary, SubagentInfo } from '@tillr/shared';
import { AlertTriangle, Check, ChevronDown, Loader2 } from 'lucide-react';

/** Formats a duration as "45s", "3m 12s" or "1h 02m". Negative/invalid values count as 0. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function defaultExpandedForViewport(): boolean {
  return typeof window === 'undefined' || window.innerWidth >= 640;
}

function activityKind(agent: SubagentInfo): ActivityKind {
  return agent.kind ?? 'subagent';
}

function kindBadgeLabel(agent: SubagentInfo): string {
  const kind = activityKind(agent);
  if (kind === 'delegation') {
    return agent.engine ? `worker · ${agent.engine}` : 'worker';
  }
  if (kind === 'background') return 'bg';
  return 'subagent';
}

function elapsedFor(agent: SubagentInfo, now: number): string {
  const start = Date.parse(agent.startedAt);
  const end = agent.status === 'running' || !agent.endedAt ? now : Date.parse(agent.endedAt);
  return formatElapsed(end - start);
}

function totalElapsedFor(subagents: SubagentInfo[], now: number): string {
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const agent of subagents) {
    const start = Date.parse(agent.startedAt);
    const end = agent.status === 'running' || !agent.endedAt ? now : Date.parse(agent.endedAt);
    if (Number.isFinite(start) && start < minStart) minStart = start;
    if (Number.isFinite(end) && end > maxEnd) maxEnd = end;
  }
  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) return '';
  return formatElapsed(maxEnd - minStart);
}

function statusText(agent: SubagentInfo): string {
  if (agent.status === 'done') return agent.summary || 'finished';
  if (agent.status === 'error') return agent.error || 'failed';
  return agent.activity || 'working';
}

function formatGroupedSummary(subagents: SubagentInfo[], hasRunning: boolean): string {
  let subCount = 0;
  let bgCount = 0;
  const workers: SubagentInfo[] = [];

  for (const item of subagents) {
    const kind = activityKind(item);
    if (kind === 'delegation') workers.push(item);
    else if (kind === 'background') bgCount += 1;
    else subCount += 1;
  }

  const parts: string[] = [];
  if (subCount > 0) parts.push(`${subCount} ${subCount === 1 ? 'subagent' : 'subagents'}`);
  if (workers.length > 0) {
    const engines = Array.from(new Set(workers.map((w) => w.engine).filter(Boolean)));
    const label = `${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}`;
    parts.push(hasRunning && engines.length > 0 ? `${label} (${engines.join(', ')})` : label);
  }
  if (bgCount > 0) parts.push(`${bgCount} bg`);
  return parts.join(' · ');
}

function formatExpandedHeader(subagents: SubagentInfo[]): string {
  let active = 0;
  let done = 0;
  let failed = 0;
  for (const item of subagents) {
    if (item.status === 'running') active += 1;
    else if (item.status === 'error') failed += 1;
    else done += 1;
  }
  const counts: string[] = [];
  if (active > 0) counts.push(`${active} active`);
  if (done > 0) counts.push(`${done} done`);
  if (failed > 0) counts.push(`${failed} failed`);
  return `Activity · ${counts.join(', ')}`;
}

function StatusIcon({ status }: { status: SubagentInfo['status'] }) {
  if (status === 'running') return <Loader2 aria-label="running" className="w-3.5 h-3.5 text-zinc-200 animate-spin shrink-0" />;
  if (status === 'error') return <AlertTriangle aria-label="failed" className="w-3.5 h-3.5 text-red-400 shrink-0" />;
  return <Check aria-label="done" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
}

function ToolStatusDot({ status }: { status: ActivityToolSummary['status'] }) {
  if (status === 'error') {
    return <span className="h-1.5 w-1.5 rounded-full bg-red-400 shrink-0" aria-label="error" />;
  }
  if (status === 'done') {
    return <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shrink-0" aria-label="done" />;
  }
  return <span className="h-1.5 w-1.5 rounded-full bg-zinc-400 shrink-0" aria-label="running" />;
}

interface SubagentsPanelProps {
  subagents: SubagentInfo[];
  onCancelDelegation?: (delegationId: string) => void;
}

/** Unified activity panel above the composer for subagents, delegated workers, and background tasks. */
export function SubagentsPanel({ subagents, onCancelDelegation }: SubagentsPanelProps) {
  const runningItems = subagents.filter((a) => a.status === 'running');
  const hasRunning = runningItems.length > 0;
  const hasError = subagents.some((a) => a.status === 'error');
  const [expanded, setExpanded] = useState(() => hasRunning && defaultExpandedForViewport());
  const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const prevHasRunningRef = useRef(hasRunning);

  useEffect(() => {
    const prev = prevHasRunningRef.current;
    prevHasRunningRef.current = hasRunning;
    if (prev && !hasRunning) {
      setExpanded(false);
    } else if (!prev && hasRunning) {
      setExpanded(defaultExpandedForViewport());
    }
  }, [hasRunning]);

  useEffect(() => {
    if (!hasRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const toggleRow = (id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const listId = 'subagents-list';
  const groupedSummary = formatGroupedSummary(subagents, hasRunning);
  const primaryActive = runningItems[0];
  const collapsedElapsed = primaryActive
    ? elapsedFor(primaryActive, now)
    : totalElapsedFor(subagents, now);

  return (
    <div
      data-testid="activity-panel"
      className="w-full max-w-full rounded-2xl bg-[#17171a] border border-white/[0.06] text-xs text-zinc-300 overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        data-testid="activity-panel-header"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2 px-3.5 py-2 text-left hover:bg-white/[0.03] transition-colors"
      >
        {expanded ? (
          <span className="flex-1 min-w-0 truncate font-medium text-zinc-200">
            {formatExpandedHeader(subagents)}
          </span>
        ) : (
          <>
            {hasRunning ? (
              <Loader2 aria-hidden="true" className="w-[13px] h-[13px] text-zinc-200 animate-spin shrink-0" />
            ) : hasError ? (
              <AlertTriangle aria-label="failed" className="w-[13px] h-[13px] text-red-400 shrink-0" />
            ) : (
              <Check aria-label="done" className="w-[13px] h-[13px] text-emerald-400 shrink-0" />
            )}
            <span className="min-w-0 truncate text-zinc-200">{groupedSummary}</span>
            {primaryActive ? (
              <span className="hidden sm:inline min-w-0 truncate text-zinc-500">
                {' · '}
                {primaryActive.name}
              </span>
            ) : (
              collapsedElapsed && (
                <span className="shrink-0 tabular-nums text-zinc-500">
                  {' · '}
                  {collapsedElapsed}
                </span>
              )
            )}
            {primaryActive && collapsedElapsed && (
              <span className="ml-auto shrink-0 tabular-nums text-zinc-500">
                {collapsedElapsed}
              </span>
            )}
          </>
        )}
        <ChevronDown
          className={`w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''} ${expanded || !collapsedElapsed || !primaryActive ? 'ml-auto' : ''}`}
        />
      </button>

      {expanded && (
        <ul id={listId} className="px-2 pb-2 space-y-1">
          {subagents.map((agent) => {
            const isRowExpanded = expandedRows.has(agent.id);
            const isDelegation = activityKind(agent) === 'delegation';
            const badge = kindBadgeLabel(agent);
            const recentTools = agent.recentTools ?? [];
            const detailId = `activity-detail-${agent.id}`;
            return (
              <li
                key={agent.id}
                data-testid="subagent-row"
                className="rounded-xl overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={isRowExpanded}
                  aria-controls={detailId}
                  onClick={() => toggleRow(agent.id)}
                  className="w-full px-1.5 py-1.5 text-left hover:bg-white/[0.03] transition-colors grid grid-cols-[auto_auto_minmax(0,1fr)_auto] sm:grid-cols-[auto_auto_minmax(0,1fr)_minmax(0,1.2fr)_auto_auto] items-center gap-x-2 gap-y-0.5 rounded-xl"
                >
                  <StatusIcon status={agent.status} />
                  <span className="shrink-0 rounded-full bg-white/[0.06] border border-white/[0.06] px-1.5 py-0.5 text-[10px] text-zinc-300">
                    {badge}
                  </span>
                  <span className="truncate text-zinc-200" title={agent.name}>{agent.name}</span>
                  <span
                    className="col-start-3 row-start-2 sm:col-start-4 sm:row-start-1 truncate text-zinc-500"
                    title={statusText(agent)}
                  >
                    {statusText(agent)}
                  </span>
                  {agent.toolCount && agent.toolCount > 0 ? (
                    <span className="hidden sm:inline sm:col-start-5 sm:row-start-1 shrink-0 rounded-full bg-white/[0.05] px-1.5 py-0.5 text-[10px] tabular-nums text-zinc-400">
                      {agent.toolCount} {agent.toolCount === 1 ? 'tool' : 'tools'}
                    </span>
                  ) : (
                    <span className="hidden sm:inline sm:col-start-5 sm:row-start-1" />
                  )}
                  <span className="col-start-4 row-start-1 sm:col-start-6 sm:w-12 text-right tabular-nums text-zinc-500">
                    {elapsedFor(agent, now)}
                  </span>
                </button>

                {isRowExpanded && (
                  <div
                    id={detailId}
                    data-testid="activity-row-details"
                    className="ml-6 mr-1.5 mb-1.5 mt-0.5 rounded-xl border border-white/[0.06] bg-[#0e0e11] px-2.5 py-2 space-y-2 text-[11px]"
                  >
                    {agent.toolCount && agent.toolCount > 0 && (
                      <div className="sm:hidden text-[10px] text-zinc-400 tabular-nums">
                        {agent.toolCount} {agent.toolCount === 1 ? 'tool' : 'tools'}
                      </div>
                    )}

                    {isDelegation && (
                      <div className="space-y-1 text-zinc-300">
                        {agent.branch && (
                          <div className="font-mono text-[10.5px] text-zinc-400 truncate">
                            branch: {agent.branch}
                          </div>
                        )}
                        {agent.changedFiles && agent.changedFiles.length > 0 && (
                          <div>
                            <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                              Changed files ({agent.changedFiles.length})
                            </div>
                            <ul className="mt-0.5 space-y-0.5 font-mono text-[10.5px] text-zinc-400">
                              {agent.changedFiles.map((file) => (
                                <li key={file} className="truncate">{file}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {agent.summary && (
                          <div className="text-zinc-300 whitespace-pre-wrap break-words">{agent.summary}</div>
                        )}
                        {agent.error && (
                          <div className="text-red-300 whitespace-pre-wrap break-words">{agent.error}</div>
                        )}
                        {agent.status === 'running' && onCancelDelegation && (
                          <div className="pt-1 flex justify-end">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onCancelDelegation(agent.id);
                              }}
                              className="rounded-full border border-white/[0.12] px-2.5 py-1 text-[11px] text-zinc-100 hover:bg-white/[0.06]"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {!isDelegation && (agent.summary || agent.error) && (
                      <div className={agent.error ? 'text-red-300 whitespace-pre-wrap break-words' : 'text-zinc-300 whitespace-pre-wrap break-words'}>
                        {agent.error || agent.summary}
                      </div>
                    )}

                    {recentTools.length > 0 && (
                      <div>
                        <div className="text-[10px] uppercase tracking-wider text-zinc-500 mb-1">
                          Recent tools
                        </div>
                        <ul className="space-y-1 max-h-40 overflow-y-auto">
                          {recentTools.map((tool) => (
                            <li key={tool.id} className="flex items-center gap-2 text-zinc-300">
                              <ToolStatusDot status={tool.status} />
                              <span className="font-medium text-zinc-200 shrink-0">{tool.name}</span>
                              {tool.summary && (
                                <span className="font-mono text-zinc-500 truncate">{tool.summary}</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {recentTools.length === 0 && !agent.branch && !(agent.changedFiles && agent.changedFiles.length > 0) && !agent.summary && !agent.error && !(isDelegation && agent.status === 'running' && onCancelDelegation) && (
                      <div className="text-zinc-500">No additional details</div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
