import { useEffect, useState } from 'react';
import type { SubagentInfo } from '@shellgui/shared';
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

function elapsedFor(agent: SubagentInfo, now: number): string {
  const start = Date.parse(agent.startedAt);
  const end = agent.status === 'running' || !agent.endedAt ? now : Date.parse(agent.endedAt);
  return formatElapsed(end - start);
}

function statusText(agent: SubagentInfo): string {
  if (agent.status === 'done') return 'finished';
  if (agent.status === 'error') return 'failed';
  return agent.activity || 'working';
}

function StatusIcon({ status }: { status: SubagentInfo['status'] }) {
  if (status === 'running') return <Loader2 aria-label="running" className="w-3.5 h-3.5 text-[#d97757] animate-spin shrink-0" />;
  if (status === 'error') return <AlertTriangle aria-label="failed" className="w-3.5 h-3.5 text-red-400 shrink-0" />;
  return <Check aria-label="done" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
}

/** Replaces the "Thinking..." pill while background subagents are running. */
export function SubagentsPanel({ subagents }: { subagents: SubagentInfo[] }) {
  const runningCount = subagents.filter((a) => a.status === 'running').length;
  const [expanded, setExpanded] = useState(() => typeof window === 'undefined' || window.innerWidth >= 640);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (runningCount === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runningCount > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const listId = 'subagents-list';
  return (
    <div className="w-full max-w-full rounded-2xl bg-[#21201e] border border-white/[0.06] text-xs text-zinc-300 overflow-hidden">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left hover:bg-white/[0.03] transition-colors"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
        <span className="flex-1 min-w-0 truncate">
          {runningCount} {runningCount === 1 ? 'subagent' : 'subagents'} working
        </span>
        <ChevronDown className={`w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && (
        <ul id={listId} className="px-3.5 pb-2 space-y-1.5">
          {subagents.map((agent) => (
            <li
              key={agent.id}
              data-testid="subagent-row"
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-x-2 gap-y-0.5"
            >
              <StatusIcon status={agent.status} />
              <span className="truncate text-zinc-200" title={agent.name}>{agent.name}</span>
              <span className="col-start-2 row-start-2 sm:col-start-3 sm:row-start-1 truncate text-zinc-500" title={statusText(agent)}>
                {statusText(agent)}
              </span>
              <span className="col-start-3 row-start-1 sm:col-start-4 sm:w-14 text-right tabular-nums text-zinc-500">
                {elapsedFor(agent, now)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
