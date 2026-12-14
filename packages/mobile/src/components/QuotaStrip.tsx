import { useState } from 'react';
import type { AgentQuota, AgentType, QuotaResponse } from '@shellgui/shared';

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
  // "2026-12-16 11:10 CET" -> "16/12 11:10"
  const iso = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}:\d{2})/.exec(raw.trim());
  if (iso) {
    return `${iso[3]}/${iso[2]} ${iso[4]}`;
  }
  // "Dec 15, 4am (Europe/Rome)" -> "Dec 15, 4am"
  return raw.replace(/\s*\([^)]*\)\s*/g, '').replace(/\s+[A-Z]{2,5}$/, '').trim() || null;
}

export function HomeQuotaBar({ quota }: { quota: QuotaResponse | null }) {
  if (!quota) return null;

  const cards: { agent: AgentType; data: AgentQuota; badgeClass: string }[] = [
    {
      agent: 'agy',
      data: quota.agy,
      badgeClass: 'text-sky-300',
    },
    {
      agent: 'claude',
      data: quota.claude,
      badgeClass: 'text-[#e8967a]',
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-2 px-4 pt-3">
      {cards.map(({ agent, data, badgeClass }) => {
        const weeklyReset = formatShortReset(data.weeklyResets);
        return (
          <div
            key={agent}
            className="rounded-2xl bg-[#21201e] border border-white/[0.06] px-3 py-2.5 space-y-1.5"
          >
            <div className="flex items-center justify-between">
              <span className={`text-[11px] font-semibold uppercase tracking-wide ${badgeClass}`}>
                {agent}
              </span>
              <span className="text-[10px] text-zinc-500">left</span>
            </div>
            <MeterRow label="5h" value={data.fiveHourRemaining} />
            <MeterRow label="7d" value={data.weeklyRemaining} />
            {weeklyReset && (
              <div className="text-[10px] text-zinc-500 truncate pt-0.5">
                Resets: <span className="text-zinc-400">{weeklyReset}</span>
              </div>
            )}
            {data.secondary &&
              (data.secondary.fiveHourRemaining !== null || data.secondary.weeklyRemaining !== null) && (
                <div
                  className="flex items-center justify-between gap-1 pt-1.5 mt-1 border-t border-white/[0.06] text-[10px]"
                  title={`${data.secondary.label} (5h / 7d)`}
                >
                  <span className="text-[#e8967a]/85 font-medium truncate">+ {data.secondary.label}</span>
                  <span className="font-mono shrink-0">
                    <span className={textColor(data.secondary.fiveHourRemaining)}>
                      {data.secondary.fiveHourRemaining === null ? '--' : `${data.secondary.fiveHourRemaining}%`}
                    </span>
                    <span className="text-zinc-600 mx-1">·</span>
                    <span className={textColor(data.secondary.weeklyRemaining)}>
                      {data.secondary.weeklyRemaining === null ? '--' : `${data.secondary.weeklyRemaining}%`}
                    </span>
                  </span>
                </div>
              )}
          </div>
        );
      })}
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
