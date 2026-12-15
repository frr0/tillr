import { useState } from 'react';
import type { AgentQuota, AgentType, QuotaResponse } from '@shellgui/shared';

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

function DualQuotaRing({
  fiveHour,
  weekly,
  letter,
  letterColor,
}: {
  fiveHour: number | null;
  weekly: number | null;
  letter: string;
  letterColor: string;
}) {
  const outerR = 12;
  const innerR = 8.4;
  const outerC = 2 * Math.PI * outerR;
  const innerC = 2 * Math.PI * innerR;
  const outerOffset = outerC * (1 - clampPct(fiveHour) / 100);
  const innerOffset = innerC * (1 - clampPct(weekly) / 100);

  return (
    <svg width="28" height="28" viewBox="0 0 28 28" className="shrink-0" aria-hidden="true">
      <g transform="rotate(-90 14 14)">
        <circle cx="14" cy="14" r={outerR} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="2.3" />
        <circle
          cx="14"
          cy="14"
          r={outerR}
          fill="none"
          stroke={strokeColor(fiveHour)}
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeDasharray={outerC}
          strokeDashoffset={outerOffset}
        />
        <circle cx="14" cy="14" r={innerR} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="2.2" />
        <circle
          cx="14"
          cy="14"
          r={innerR}
          fill="none"
          stroke={strokeColor(weekly)}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeDasharray={innerC}
          strokeDashoffset={innerOffset}
        />
      </g>
      <text
        x="14"
        y="14.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill={letterColor}
        fontSize="8.5"
        fontWeight="700"
        fontFamily="ui-sans-serif, system-ui, sans-serif"
      >
        {letter}
      </text>
    </svg>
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

export function HomeQuotaBar({ quota }: { quota: QuotaResponse | null }) {
  const [openAgent, setOpenAgent] = useState<AgentType | null>(null);

  if (!quota) return null;

  const items: {
    agent: AgentType;
    letter: string;
    letterColor: string;
    badgeClass: string;
    data: AgentQuota;
  }[] = [
    {
      agent: 'agy',
      letter: 'A',
      letterColor: '#7dd3fc',
      badgeClass: 'text-sky-300',
      data: quota.agy,
    },
    {
      agent: 'claude',
      letter: 'C',
      letterColor: '#e8967a',
      badgeClass: 'text-[#e8967a]',
      data: quota.claude,
    },
  ];

  const activeItem = openAgent ? items.find((i) => i.agent === openAgent) ?? null : null;

  return (
    <div className="flex items-center gap-1 shrink-0">
      {items.map(({ agent, letter, letterColor, data }) => {
        const isOpen = openAgent === agent;
        const hasSecondary = Boolean(
          data.secondary &&
            (data.secondary.fiveHourRemaining !== null || data.secondary.weeklyRemaining !== null),
        );
        return (
          <button
            key={agent}
            type="button"
            onClick={() => setOpenAgent((cur) => (cur === agent ? null : agent))}
            aria-label={`${agent.toUpperCase()} quota`}
            aria-expanded={isOpen}
            className={`flex items-center gap-1.5 rounded-full bg-[#21201e] border px-1.5 py-1 active:scale-95 transition-all ${
              isOpen ? 'border-white/25 bg-[#2a2926]' : 'border-white/[0.07]'
            }`}
          >
            <DualQuotaRing
              fiveHour={data.fiveHourRemaining}
              weekly={data.weeklyRemaining}
              letter={letter}
              letterColor={letterColor}
            />
            <div className="flex flex-col items-start leading-none gap-0.5 font-mono text-[10px] tabular-nums">
              <span className="flex items-center gap-1">
                <span className="text-zinc-500">5h</span>
                <span className={`font-semibold ${textColor(data.fiveHourRemaining)}`}>
                  {data.fiveHourRemaining === null ? '--' : `${data.fiveHourRemaining}%`}
                </span>
              </span>
              <span className="flex items-center gap-1">
                <span className="text-zinc-500">7d</span>
                <span className={`font-semibold ${textColor(data.weeklyRemaining)}`}>
                  {data.weeklyRemaining === null ? '--' : `${data.weeklyRemaining}%`}
                </span>
              </span>
            </div>
            {hasSecondary && data.secondary && (
              <div
                className="flex items-center gap-1 pl-1.5 border-l border-white/[0.08]"
                title={`${data.secondary.label} (5h / 7d)`}
              >
                <span className="text-[9px] font-sans font-bold text-[#e8967a] leading-none">
                  {data.secondary.label[0]}
                </span>
                <div className="flex flex-col items-end leading-none gap-0.5 font-mono text-[10px] tabular-nums">
                  <span className={`font-semibold ${textColor(data.secondary.fiveHourRemaining)}`}>
                    {data.secondary.fiveHourRemaining === null ? '--' : `${data.secondary.fiveHourRemaining}%`}
                  </span>
                  <span className={`font-semibold ${textColor(data.secondary.weeklyRemaining)}`}>
                    {data.secondary.weeklyRemaining === null ? '--' : `${data.secondary.weeklyRemaining}%`}
                  </span>
                </div>
              </div>
            )}
          </button>
        );
      })}

      {activeItem && (
        <>
          <div
            className="fixed inset-0 z-30"
            aria-hidden="true"
            onClick={() => setOpenAgent(null)}
          />
          <div
            role="dialog"
            aria-label={`${activeItem.agent.toUpperCase()} quota details`}
            className="absolute right-3 top-full mt-1.5 z-40 w-60 rounded-2xl bg-[#21201e] border border-white/[0.08] px-3.5 py-3 shadow-2xl shadow-black/60 space-y-2"
          >
            <div className="flex items-center justify-between">
              <span className={`text-[11px] font-semibold uppercase tracking-wide ${activeItem.badgeClass}`}>
                {activeItem.agent}
              </span>
              <span className="text-[10px] text-zinc-500">left</span>
            </div>
            <MeterRow label="5h" value={activeItem.data.fiveHourRemaining} />
            <MeterRow label="7d" value={activeItem.data.weeklyRemaining} />
            {formatShortReset(activeItem.data.weeklyResets) && (
              <div className="text-[10px] text-zinc-500 truncate pt-0.5">
                Resets: <span className="text-zinc-400">{formatShortReset(activeItem.data.weeklyResets)}</span>
              </div>
            )}
            {activeItem.data.secondary &&
              (activeItem.data.secondary.fiveHourRemaining !== null ||
                activeItem.data.secondary.weeklyRemaining !== null) && (
                <div
                  className="flex items-center justify-between gap-1 pt-1.5 mt-1 border-t border-white/[0.06] text-[10px]"
                  title={`${activeItem.data.secondary.label} (5h / 7d)`}
                >
                  <span className="text-[#e8967a]/85 font-medium truncate">
                    + {activeItem.data.secondary.label}
                  </span>
                  <span className="font-mono shrink-0">
                    <span className={textColor(activeItem.data.secondary.fiveHourRemaining)}>
                      {activeItem.data.secondary.fiveHourRemaining === null
                        ? '--'
                        : `${activeItem.data.secondary.fiveHourRemaining}%`}
                    </span>
                    <span className="text-zinc-600 mx-1">·</span>
                    <span className={textColor(activeItem.data.secondary.weeklyRemaining)}>
                      {activeItem.data.secondary.weeklyRemaining === null
                        ? '--'
                        : `${activeItem.data.secondary.weeklyRemaining}%`}
                    </span>
                  </span>
                </div>
              )}
          </div>
        </>
      )}
    </div>
  );
}

export function ChatQuotaPill({ quota }: { quota: AgentQuota | null }) {
  const [showSecondary, setShowSecondary] = useState(false);

  if (!quota || (quota.fiveHourRemaining === null && quota.weeklyRemaining === null)) {
    return null;
  }

  const hasSecondary = Boolean(
    quota.secondary &&
      (quota.secondary.fiveHourRemaining !== null || quota.secondary.weeklyRemaining !== null),
  );
  const active = showSecondary && hasSecondary && quota.secondary ? quota.secondary : quota;
  const isSecondary = showSecondary && hasSecondary && Boolean(quota.secondary);

  const content = (
    <>
      {isSecondary && (
        <span className="text-[#e8967a] font-sans font-semibold mr-0.5">{quota.secondary!.label[0]}</span>
      )}
      <span>
        <span className="text-zinc-500">5h </span>
        <span className={textColor(active.fiveHourRemaining)}>
          {active.fiveHourRemaining === null ? '--' : `${active.fiveHourRemaining}%`}
        </span>
      </span>
      <span className="text-zinc-700">·</span>
      <span>
        <span className="text-zinc-500">7d </span>
        <span className={textColor(active.weeklyRemaining)}>
          {active.weeklyRemaining === null ? '--' : `${active.weeklyRemaining}%`}
        </span>
      </span>
    </>
  );

  const baseClass =
    'flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#21201e] border border-white/[0.06] text-[10px] font-mono shrink-0';

  if (hasSecondary) {
    return (
      <button
        type="button"
        onClick={() => setShowSecondary((v) => !v)}
        aria-label={isSecondary ? 'Showing Claude quota, tap for Gemini' : 'Showing Gemini quota, tap for Claude'}
        className={`${baseClass} active:scale-95 transition-transform`}
      >
        {content}
      </button>
    );
  }

  return <div className={baseClass}>{content}</div>;
}
