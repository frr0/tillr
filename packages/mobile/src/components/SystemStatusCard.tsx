import { useCallback, useEffect, useState } from 'react';
import type { SystemMetricsResponse } from '@tillr/shared';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { TillrClient, type ConnectionConfig } from '../api/client';

interface SystemStatusCardProps {
  config: ConnectionConfig;
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatEur(eur: number): string {
  if (eur < 0.01 && eur > 0) return `€${eur.toFixed(4)}`;
  return `€${eur.toFixed(2)}`;
}

function formatKwh(kwh: number): string {
  if (kwh < 0.1 && kwh > 0) return `${kwh.toFixed(3)} kWh`;
  return `${kwh.toFixed(2)} kWh`;
}

function tempColor(c: number | null): string {
  if (c === null) return 'text-zinc-500';
  if (c >= 80) return 'text-red-400';
  if (c >= 65) return 'text-amber-400';
  return 'text-emerald-300';
}

export function SystemStatusCard({ config }: SystemStatusCardProps) {
  const [metrics, setMetrics] = useState<SystemMetricsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [priceInput, setPriceInput] = useState('0.25');
  const [overheadInput, setOverheadInput] = useState('6');
  const [saving, setSaving] = useState(false);

  const fetchMetrics = useCallback(async () => {
    setLoading(true);
    try {
      const client = new TillrClient(config);
      const data = await client.getSystemMetrics();
      setMetrics(data);
      setError(null);
      setPriceInput((prev) => (showSettings ? prev : String(data.energy.pricePerKwh)));
      setOverheadInput((prev) => (showSettings ? prev : String(data.power.overheadWatts)));
    } catch (err) {
      setError((err as Error).message || 'Unable to read PC data');
    } finally {
      setLoading(false);
    }
  }, [config, showSettings]);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      await fetchMetrics();
    };
    void run();
    const id = setInterval(() => {
      if (!cancelled) void fetchMetrics();
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [fetchMetrics]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const price = Number(priceInput.replace(',', '.'));
    const overhead = Number(overheadInput.replace(',', '.'));
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(overhead) || overhead < 0) {
      setError('Enter valid numeric values (>= 0).');
      return;
    }
    setSaving(true);
    try {
      const client = new TillrClient(config);
      const updated = await client.updateEnergySettings({
        pricePerKwh: price,
        overheadWatts: overhead,
      });
      setMetrics(updated);
      setError(null);
      setShowSettings(false);
    } catch (err) {
      setError((err as Error).message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async (scope: 'today' | 'month') => {
    setSaving(true);
    try {
      const client = new TillrClient(config);
      const updated = await client.updateEnergySettings({ reset: scope });
      setMetrics(updated);
      setError(null);
    } catch (err) {
      setError((err as Error).message || 'Reset failed');
    } finally {
      setSaving(false);
    }
  };

  const powerSourceLabel =
    metrics?.power.source === 'battery-discharge'
      ? 'Battery'
      : metrics?.power.source === 'apu-ppt'
        ? `APU ${metrics.power.apuWatts?.toFixed(1) ?? '?'}W + ${metrics.power.overheadWatts}W`
        : 'Base estimate';

  const tempEntries = metrics
    ? ([
        { name: 'CPU', value: metrics.temperatures.cpuC },
        { name: 'GPU', value: metrics.temperatures.gpuC },
        { name: 'SSD', value: metrics.temperatures.nvmeC },
      ].filter((item): item is { name: string; value: number } => item.value !== null))
    : [];

  return (
    <div data-testid="system-status-card" className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          {metrics ? (
            <p className="text-xs font-mono text-zinc-400 truncate">
              {metrics.hostname} · up {formatDuration(metrics.uptimeSeconds)}
            </p>
          ) : (
            <p className="text-xs font-mono text-zinc-500">
              {error ? 'PC status unavailable' : 'Reading PC sensors...'}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => void fetchMetrics()}
          disabled={loading}
          aria-label="Refresh PC status"
          className="inline-flex items-center justify-center rounded-lg border border-white/[0.08] hover:bg-white/[0.06] disabled:opacity-50 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition-colors shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}

      {metrics && (
        <>
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-zinc-400 shrink-0">Power</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-[#f4f4f5]">
                  {metrics.power.currentWatts.toFixed(1)} W
                </span>
                <span className="ml-1.5 text-zinc-500">{powerSourceLabel}</span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-zinc-400 shrink-0">Today</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-[#f4f4f5]">
                  {formatEur(metrics.energy.todayCostEur)}
                </span>
                <span className="ml-1.5 text-zinc-500">
                  {formatKwh(metrics.energy.todayKwh)} · {formatDuration(metrics.energy.todaySeconds)}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-zinc-400 shrink-0">This month</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-[#f4f4f5]">
                  {formatEur(metrics.energy.monthCostEur)}
                </span>
                <span className="ml-1.5 text-zinc-500">
                  {formatKwh(metrics.energy.monthKwh)} · {formatDuration(metrics.energy.monthSeconds)}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-zinc-400 shrink-0">Projection</span>
              <span className="font-mono text-right flex flex-wrap items-center justify-end gap-x-1.5">
                <span className="font-semibold text-[#f4f4f5]">
                  {formatEur(metrics.energy.projectedDayCostEur)}/d ·{' '}
                  {formatEur(metrics.energy.projectedMonthCostEur)}/mo
                </span>
                <span className="text-zinc-500">{metrics.energy.pricePerKwh} €/kWh ·</span>
                <button
                  type="button"
                  aria-label="Rate settings"
                  aria-expanded={showSettings}
                  onClick={() => {
                    if (!showSettings) {
                      setPriceInput(String(metrics.energy.pricePerKwh));
                      setOverheadInput(String(metrics.power.overheadWatts));
                    }
                    setShowSettings((v) => !v);
                  }}
                  className="underline text-zinc-300 hover:text-white transition-colors"
                >
                  Rate
                </button>
              </span>
            </div>
          </div>

          {showSettings && (
            <form
              onSubmit={handleSaveSettings}
              className="border-t border-white/[0.06] pt-3 space-y-3"
            >
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Rate (€/kWh)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={priceInput}
                    onChange={(e) => setPriceInput(e.target.value)}
                    className="w-full rounded-lg bg-[#141417] border border-white/[0.1] px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-white/[0.25]"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">System overhead (W)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={overheadInput}
                    onChange={(e) => setOverheadInput(e.target.value)}
                    className="w-full rounded-lg bg-[#141417] border border-white/[0.1] px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-white/[0.25]"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleReset('today')}
                    className="inline-flex items-center gap-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] px-2.5 py-1.5 text-[11px] text-zinc-300 transition-colors"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset today
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleReset('month')}
                    className="inline-flex items-center gap-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] px-2.5 py-1.5 text-[11px] text-zinc-300 transition-colors"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset month
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 px-3 py-1.5 text-xs font-semibold text-[#0a0a0b] transition-colors"
                >
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          )}

          <div className="border-t border-white/[0.06] pt-4 space-y-3.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-zinc-400">CPU</span>
                <span className="font-mono">
                  <span className="font-semibold text-[#f4f4f5]">
                    {metrics.cpu.usagePercent !== null
                      ? `${metrics.cpu.usagePercent.toFixed(0)}%`
                      : '—'}
                  </span>
                  <span className="ml-1.5 text-zinc-500">
                    {metrics.cpu.cores} core · load {metrics.cpu.loadAvg[0].toFixed(2)}
                  </span>
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="CPU usage"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={
                  metrics.cpu.usagePercent !== null
                    ? Math.round(metrics.cpu.usagePercent)
                    : undefined
                }
                className="h-1.5 w-full rounded bg-white/[0.08] overflow-hidden"
              >
                <div
                  className="h-full rounded bg-zinc-200 transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, metrics.cpu.usagePercent ?? 0))}%` }}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-zinc-400">RAM</span>
                <span className="font-mono">
                  <span className="font-semibold text-[#f4f4f5]">
                    {metrics.memory.usedPercent.toFixed(0)}%
                  </span>
                  <span className="ml-1.5 text-zinc-500">
                    {formatGiB(metrics.memory.usedBytes)} / {formatGiB(metrics.memory.totalBytes)}
                  </span>
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="RAM usage"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(metrics.memory.usedPercent)}
                className="h-1.5 w-full rounded bg-white/[0.08] overflow-hidden"
              >
                <div
                  className="h-full rounded bg-sky-400 transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, metrics.memory.usedPercent))}%` }}
                />
              </div>
            </div>

            {(tempEntries.length > 0 || metrics.fanRpm !== null) && (
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-zinc-400 shrink-0">Temp / Fan</span>
                <span className="font-mono flex flex-wrap items-center justify-end gap-x-1.5">
                  {tempEntries.map((item, idx) => (
                    <span key={item.name} className="inline-flex items-center gap-1.5">
                      {idx > 0 && <span className="text-zinc-600">·</span>}
                      <span className={tempColor(item.value)}>
                        {item.name} {item.value.toFixed(0)}°
                      </span>
                    </span>
                  ))}
                  {metrics.fanRpm !== null && (
                    <>
                      {tempEntries.length > 0 && <span className="text-zinc-600">·</span>}
                      <span className="text-zinc-400">{metrics.fanRpm} RPM</span>
                    </>
                  )}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-zinc-400 shrink-0">Power supply</span>
              {metrics.battery.present ? (
                <span className="font-mono text-right truncate">
                  <span className="font-semibold text-[#f4f4f5]">
                    {metrics.battery.capacityPercent !== null
                      ? `${metrics.battery.capacityPercent}%`
                      : '—'}
                  </span>
                  {metrics.battery.status && (
                    <span className="ml-1.5 text-zinc-400">{metrics.battery.status}</span>
                  )}
                  <span className="ml-1.5 text-zinc-500">
                    · {metrics.battery.acOnline ? 'AC connected' : 'On battery'}
                  </span>
                </span>
              ) : (
                <span className="font-mono text-zinc-300">AC direct</span>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
