import { agentMeta } from '../agents';
import { useState } from 'react';
import type { AgentQuota, AgentType, QuotaResponse } from '@shellgui/shared';
import { AgentIcon } from './AgentIcon';
import { BottomSheet } from './BottomSheet';

function strokeColor(pct: number | null): string {
  if (pct === null) return '#3f3f46';
  if (pct <= 15) return '#ef4444';
  if (pct <= 40) return '#fbbf24';
  return '#34d399';
}

function barColor(pct: number | null): string {
  if (pct === null) return 'bg-zinc-700';
  if (pct <= 15) return 'bg-red-500';
  if (pct <= 40) return 'bg-amber-400';
  return 'bg-emerald-400';
}

function textColor(pct: number | null): string {
  if (pct === null) return 'text-zinc-500';
  if (pct <= 15) return 'text-red-400';
  if (pct <= 40) return 'text-amber-300';
  return 'text-emerald-300';
}

function clampPct(pct: number | null): number {
  if (pct === null || Number.isNaN(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}

function hasSecondaryQuota(data: AgentQuota): boolean {
  return Boolean(
    data.secondary &&
      (data.secondary.fiveHourRemaining !== null || data.secondary.weeklyRemaining !== null),
  );
}

function DualQuotaRing({
  fiveHour,
  weekly,
  agent,
  title,
}: {
  fiveHour: number | null;
  weekly: number | null;
  agent: AgentType;
  title?: string;
}) {
  const outerR = 13.5;
  const innerR = 9.7;
  const outerC = 2 * Math.PI * outerR;
  const innerC = 2 * Math.PI * innerR;
  const outerOffset = outerC * (1 - clampPct(fiveHour) / 100);
  const innerOffset = innerC * (1 - clampPct(weekly) / 100);

  return (
    <span
      className="relative inline-flex items-center justify-center w-8 h-8 shrink-0"
      title={title}
    >
      <svg width="32" height="32" viewBox="0 0 32 32" className="shrink-0" aria-hidden="true">
        <g transform="rotate(-90 16 16)">
          <circle
            cx="16"
            cy="16"
            r={outerR}
            fill="none"
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="2.2"
          />
          <circle
            cx="16"
            cy="16"
            r={outerR}
            fill="none"
            stroke={strokeColor(fiveHour)}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={outerC}
            strokeDashoffset={outerOffset}
          />
          <circle
            cx="16"
            cy="16"
            r={innerR}
            fill="none"
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="2.1"
          />
          <circle
            cx="16"
            cy="16"
            r={innerR}
            fill="none"
            stroke={strokeColor(weekly)}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeDasharray={innerC}
            strokeDashoffset={innerOffset}
          />
        </g>
      </svg>
      <span
        className={`absolute inset-0 flex items-center justify-center pointer-events-none ${agentMeta(agent).text}`}
      >
        <AgentIcon agent={agent} className="w-3 h-3" />
      </span>
    </span>
  );
}

function MeterRow({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      <span className="text-zinc-500 w-5 shrink-0">{label}</span>
      <div className="flex-1 h-1.5 rounded-full bg-zinc-800 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${barColor(value)}`}
          style={{ width: `${value ?? 0}%` }}
        />
      </div>
      <span className={`font-mono font-medium w-8 text-right shrink-0 ${textColor(value)}`}>
        {value === null ? '--' : `${value}%`}
      </span>
    </div>
  );
}

function formatShortReset(raw?: string): string | null {
  if (!raw) return null;
  // "2026-12-16 11:10 CET" or "2026-12-16T10:10:47Z" -> "16/12 11:10"
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{2}:\d{2})/.exec(raw.trim());
  if (iso) {
    return `${iso[3]}/${iso[2]} ${iso[4]}`;
  }
  // "Dec 15, 4am (Europe/Rome)" -> "Dec 15, 4am"
  return raw.replace(/\s*\([^)]*\)\s*/g, '').replace(/\s+[A-Z]{2,5}$/, '').trim() || null;
}

function QuotaDetailsPopover({
  agent,
  data,
  onClose,
}: {
  agent: AgentType;
  data: AgentQuota;
  onClose: () => void;
}) {
  const badgeClass = agentMeta(agent).text;

  return (
    <>
      <div className="fixed inset-0 z-30" aria-hidden="true" onClick={onClose} />
      <div
        role="dialog"
        aria-label={`${agent.toUpperCase()} quota details`}
        className="absolute right-3 top-full mt-1.5 z-40 w-60 rounded-[24px] bg-[#17171a] border border-white/[0.08] px-4 py-3.5 shadow-2xl shadow-black/60 space-y-2"
      >
        <div className="flex items-center justify-between">
          <span className={`text-[11px] font-semibold uppercase tracking-wide ${badgeClass}`}>
            {agent}
          </span>
          <span className="text-[10px] text-zinc-500">left</span>
        </div>
        <MeterRow label="5h" value={data.fiveHourRemaining} />
        <MeterRow label="7d" value={data.weeklyRemaining} />
        {formatShortReset(data.weeklyResets) && (
          <div className="text-[10px] text-zinc-500 truncate pt-0.5">
            Resets: <span className="text-zinc-400">{formatShortReset(data.weeklyResets)}</span>
          </div>
        )}
        {hasSecondaryQuota(data) && data.secondary && (
          <div
            className="flex items-center justify-between gap-1 pt-1.5 mt-1 border-t border-white/[0.06] text-[10px]"
            title={`${data.secondary.label} (5h / 7d)`}
          >
            <span className="text-zinc-200/85 font-medium truncate">
              + {data.secondary.label}
            </span>
            <span className="font-mono shrink-0">
              <span className={textColor(data.secondary.fiveHourRemaining)}>
                {data.secondary.fiveHourRemaining === null
                  ? '--'
                  : `${data.secondary.fiveHourRemaining}%`}
              </span>
              <span className="text-zinc-600 mx-1">·</span>
              <span className={textColor(data.secondary.weeklyRemaining)}>
                {data.secondary.weeklyRemaining === null
                  ? '--'
                  : `${data.secondary.weeklyRemaining}%`}
              </span>
            </span>
          </div>
        )}
      </div>
    </>
  );
}

function SubscriptionRingsButton({
  agent,
  data,
  isOpen,
  onClick,
}: {
  agent: AgentType;
  data: AgentQuota;
  isOpen: boolean;
  onClick: () => void;
}) {
  const showSecondary = hasSecondaryQuota(data) && data.secondary;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${agent.toUpperCase()} quota`}
      aria-expanded={isOpen}
      className={`flex items-center gap-1 rounded-full bg-[#17171a] border p-1 active:scale-95 transition-all ${
        isOpen ? 'border-white/25 bg-[#222226]' : 'border-white/[0.07]'
      }`}
    >
      <DualQuotaRing
        fiveHour={data.fiveHourRemaining}
        weekly={data.weeklyRemaining}
        agent={agent}
        title={agent === 'agy' ? 'Gemini (5h / 7d)' : 'Claude (5h / 7d)'}
      />
      {showSecondary && (
        <DualQuotaRing
          fiveHour={showSecondary.fiveHourRemaining}
          weekly={showSecondary.weeklyRemaining}
          agent="claude"
          title={`${showSecondary.label} (5h / 7d)`}
        />
      )}
    </button>
  );
}

export function HomeQuotaBar({ quota }: { quota: QuotaResponse | null }) {
  const [openAgent, setOpenAgent] = useState<AgentType | null>(null);

  if (!quota) return null;

  const activeData = openAgent === 'agy' ? quota.agy : openAgent === 'claude' ? quota.claude : null;

  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <SubscriptionRingsButton
        agent="agy"
        data={quota.agy}
        isOpen={openAgent === 'agy'}
        onClick={() => setOpenAgent((cur) => (cur === 'agy' ? null : 'agy'))}
      />
      <SubscriptionRingsButton
        agent="claude"
        data={quota.claude}
        isOpen={openAgent === 'claude'}
        onClick={() => setOpenAgent((cur) => (cur === 'claude' ? null : 'claude'))}
      />

      {openAgent && activeData && (
        <QuotaDetailsPopover
          agent={openAgent}
          data={activeData}
          onClose={() => setOpenAgent(null)}
        />
      )}
    </div>
  );
}

export function ChatQuotaPill({
  agent = 'agy',
  quota,
}: {
  agent?: AgentType;
  quota: AgentQuota | null;
}) {
  const [open, setOpen] = useState(false);

  // QuotaResponse only covers agy and claude: never show another agent's quota on an opencode/codex chat.
  if (
    (agent !== 'agy' && agent !== 'claude') ||
    !quota ||
    (quota.fiveHourRemaining === null && quota.weeklyRemaining === null)
  ) {
    return null;
  }

  return (
    <div className="flex items-center shrink-0">
      <SubscriptionRingsButton
        agent={agent}
        data={quota}
        isOpen={open}
        onClick={() => setOpen((v) => !v)}
      />
      {open && (
        <QuotaDetailsPopover agent={agent} data={quota} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

/** True when the chat's agent has quota numbers worth showing (same rule as ChatQuotaPill). */
export function hasChatQuota(agent: AgentType, quota: AgentQuota | null): quota is AgentQuota {
  return Boolean(
    (agent === 'agy' || agent === 'claude') &&
      quota &&
      (quota.fiveHourRemaining !== null || quota.weeklyRemaining !== null),
  );
}

function pctLabel(value: number | null): string {
  return value === null ? '--' : `${value}%`;
}

/** Compact "5h 80% - 7d 60%" summary plus the rings, for the chat overflow menu. */
export function ChatQuotaSummary({
  agent,
  data,
  label = 'Usage',
}: {
  agent: AgentType;
  data: AgentQuota;
  label?: string;
}) {
  return (
    <span className="flex items-center gap-3 min-w-0">
      <DualQuotaRing
        fiveHour={data.fiveHourRemaining}
        weekly={data.weeklyRemaining}
        agent={agent}
      />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-zinc-100">{label}</span>
        <span className="block text-xs text-zinc-400 font-mono truncate">
          5h {pctLabel(data.fiveHourRemaining)} · 7d {pctLabel(data.weeklyRemaining)}
        </span>
      </span>
    </span>
  );
}

/** Full quota details (same numbers as the quota popover) in a bottom sheet. */
export function QuotaDetailsSheet({
  open,
  onClose,
  agent,
  data,
}: {
  open: boolean;
  onClose: () => void;
  agent: AgentType;
  data: AgentQuota;
}) {
  const reset = formatShortReset(data.weeklyResets);
  return (
    <BottomSheet open={open} onClose={onClose} title="Usage" subtitle={`${agent.toUpperCase()} quota left`} bodyClassName="space-y-2.5">
      <MeterRow label="5h" value={data.fiveHourRemaining} />
      <MeterRow label="7d" value={data.weeklyRemaining} />
      {reset && (
        <div className="text-xs text-zinc-500 truncate pt-0.5">
          Resets: <span className="text-zinc-400">{reset}</span>
        </div>
      )}
      {hasSecondaryQuota(data) && data.secondary && (
        <div className="flex items-center justify-between gap-1 pt-2 mt-1 border-t border-white/[0.06] text-xs">
          <span className="text-zinc-200/85 font-medium truncate">+ {data.secondary.label}</span>
          <span className="font-mono shrink-0">
            <span className={textColor(data.secondary.fiveHourRemaining)}>
              {pctLabel(data.secondary.fiveHourRemaining)}
            </span>
            <span className="text-zinc-600 mx-1">·</span>
            <span className={textColor(data.secondary.weeklyRemaining)}>
              {pctLabel(data.secondary.weeklyRemaining)}
            </span>
          </span>
        </div>
      )}
    </BottomSheet>
  );
}
