import { agentMeta } from '../agents';
import { useState } from 'react';
import type { AgentQuota, AgentType, QuotaResponse } from '@tillr/shared';
import { AgentIcon } from './AgentIcon';
import { BottomSheet } from './BottomSheet';

function strokeColor(pct: number | null): string {
  if (pct === null) return 'var(--border-color-strong)';
  if (pct <= 15) return 'var(--color-danger)';
  if (pct <= 40) return 'var(--color-warning)';
  return 'var(--color-success)';
}

function barColor(pct: number | null): string {
  if (pct === null) return 'bg-accent-soft';
  if (pct <= 15) return 'bg-danger';
  if (pct <= 40) return 'bg-warning';
  return 'bg-success';
}

function textColor(pct: number | null): string {
  if (pct === null) return 'text-dim';
  if (pct <= 15) return 'text-danger';
  if (pct <= 40) return 'text-warning';
  return 'text-success';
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
            stroke="var(--border-color-default)"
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
            stroke="var(--border-color-default)"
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
      <span className="text-dim w-5 shrink-0">{label}</span>
      <div className="flex-1 h-1.5 rounded-full bg-elevated overflow-hidden">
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
        className="absolute right-3 top-full mt-1.5 z-40 w-60 rounded-box bg-surface border border-default px-4 py-3.5 shadow-2xl shadow-black/60 space-y-2"
      >
        <div className="flex items-center justify-between">
          <span className={`text-[11px] font-semibold uppercase tracking-wide ${badgeClass}`}>
            {agent}
          </span>
          <span className="text-[10px] text-dim">left</span>
        </div>
        <MeterRow label="5h" value={data.fiveHourRemaining} />
        <MeterRow label="7d" value={data.weeklyRemaining} />
        {formatShortReset(data.weeklyResets) && (
          <div className="text-[10px] text-dim truncate pt-0.5">
            Resets: <span className="text-muted">{formatShortReset(data.weeklyResets)}</span>
          </div>
        )}
        {hasSecondaryQuota(data) && data.secondary && (
          <div
            className="flex items-center justify-between gap-1 pt-1.5 mt-1 border-t border-default text-[10px]"
            title={`${data.secondary.label} (5h / 7d)`}
          >
            <span className="text-body font-medium truncate">
              + {data.secondary.label}
            </span>
            <span className="font-mono shrink-0">
              <span className={textColor(data.secondary.fiveHourRemaining)}>
                {data.secondary.fiveHourRemaining === null
                  ? '--'
                  : `${data.secondary.fiveHourRemaining}%`}
              </span>
              <span className="text-dim mx-1">·</span>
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
      className={`flex items-center gap-1 rounded-full bg-surface border p-1 active:scale-95 transition-all ${
        isOpen ? 'border-strong bg-elevated' : 'border-default'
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
        <span className="block text-sm font-medium text-primary">{label}</span>
        <span className="block text-xs text-muted font-mono truncate">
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
        <div className="text-xs text-dim truncate pt-0.5">
          Resets: <span className="text-muted">{reset}</span>
        </div>
      )}
      {hasSecondaryQuota(data) && data.secondary && (
        <div className="flex items-center justify-between gap-1 pt-2 mt-1 border-t border-default text-xs">
          <span className="text-body font-medium truncate">+ {data.secondary.label}</span>
          <span className="font-mono shrink-0">
            <span className={textColor(data.secondary.fiveHourRemaining)}>
              {pctLabel(data.secondary.fiveHourRemaining)}
            </span>
            <span className="text-dim mx-1">·</span>
            <span className={textColor(data.secondary.weeklyRemaining)}>
              {pctLabel(data.secondary.weeklyRemaining)}
            </span>
          </span>
        </div>
      )}
    </BottomSheet>
  );
}
