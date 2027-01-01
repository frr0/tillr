import { useCallback, useEffect, useRef, useState } from 'react';
import type { SystemMetricsResponse } from '@tillr/shared';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { COMPACT_BUTTON, FIELD } from './shapes';
import { ToggleSwitch } from './ToggleSwitch';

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
  if (c === null) return 'text-dim';
  if (c >= 80) return 'text-danger';
  if (c >= 65) return 'text-warning';
  return 'text-success';
}

export function SystemStatusCard({ config }: SystemStatusCardProps) {
  const [metrics, setMetrics] = useState<SystemMetricsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [priceInput, setPriceInput] = useState('0.25');
  const [overheadInput, setOverheadInput] = useState('6');
  const [saving, setSaving] = useState(false);
  const [keepAwakeSaving, setKeepAwakeSaving] = useState(false);
  const [keepAwakeError, setKeepAwakeError] = useState<string | null>(null);
  const pollGenRef = useRef(0);
  const keepAwakePendingRef = useRef(false);
  const activeFetchesRef = useRef(0);

  const fetchMetrics = useCallback(async (silent = false) => {
    const gen = ++pollGenRef.current;
    activeFetchesRef.current += 1;
    setLoading(true);
    try {
      const client = new TillrClient(config);
      const data = await client.getSystemMetrics();
      if (gen === pollGenRef.current && !keepAwakePendingRef.current) {
        setMetrics(data);
        setError(null);
        if (!silent) {
          setKeepAwakeError(null);
        }
        setPriceInput((prev) => (showSettings ? prev : String(data.energy.pricePerKwh)));
        setOverheadInput((prev) => (showSettings ? prev : String(data.power.overheadWatts)));
      }
    } catch (err) {
      if (gen === pollGenRef.current) {
        setError((err as Error).message || 'Unable to read PC data');
      }
    } finally {
      activeFetchesRef.current -= 1;
      if (activeFetchesRef.current === 0) {
        setLoading(false);
      }
    }
  }, [config, showSettings]);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      await fetchMetrics(true);
    };
    void run();
    const id = setInterval(() => {
      if (!cancelled) void fetchMetrics(true);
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

  const handleToggleKeepAwake = async () => {
    const current = metrics?.keepAwake;
    if (!current || !current.supported || keepAwakeSaving) return;
    keepAwakePendingRef.current = true;
    setKeepAwakeSaving(true);
    setKeepAwakeError(null);
    try {
      const client = new TillrClient(config);
      const updated = await client.updateKeepAwake({ enabled: !current.enabled });
      pollGenRef.current += 1;
      setMetrics(updated);
      setError(null);
    } catch (err) {
      pollGenRef.current += 1;
      setKeepAwakeError((err as Error).message || 'Failed to update keep awake');
    } finally {
      keepAwakePendingRef.current = false;
      setKeepAwakeSaving(false);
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
            <p className="text-xs font-mono text-muted truncate">
              {metrics.hostname} · up {formatDuration(metrics.uptimeSeconds)}
            </p>
          ) : (
            <p className="text-xs font-mono text-dim">
              {error ? 'PC status unavailable' : 'Reading PC sensors...'}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={() => void fetchMetrics(false)}
          disabled={loading}
          aria-label="Refresh PC status"
          className={`${COMPACT_BUTTON} shrink-0 border-default hover:bg-elevated font-medium text-body`}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}

      {metrics && (
        <>
          {metrics.keepAwake && (
            <div className="border-t border-default pt-4 pb-4 border-b">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-primary">Keep awake</span>
                    {metrics.keepAwake.active && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-muted">
                        <span
                          aria-hidden="true"
                          className="inline-block h-1.5 w-1.5 rounded-full bg-success"
                        />
                        Active
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-dim">Prevent sleep and hibernation</p>
                  {!metrics.keepAwake.supported && (
                    <p className="text-[11px] text-dim">Unsupported on this host</p>
                  )}
                  {(keepAwakeError ?? metrics.keepAwake.error) && (
                    <p role="alert" className="text-[11px] text-danger">
                      {keepAwakeError ?? metrics.keepAwake.error}
                    </p>
                  )}
                </div>
                <ToggleSwitch
                  checked={metrics.keepAwake.enabled}
                  label="Keep awake"
                  disabled={!metrics.keepAwake.supported || keepAwakeSaving}
                  onClick={() => void handleToggleKeepAwake()}
                />
              </div>
            </div>
          )}

          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted shrink-0">Power</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-primary">
                  {metrics.power.currentWatts.toFixed(1)} W
                </span>
                <span className="ml-1.5 text-dim">{powerSourceLabel}</span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted shrink-0">Today</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-primary">
                  {formatEur(metrics.energy.todayCostEur)}
                </span>
                <span className="ml-1.5 text-dim">
                  {formatKwh(metrics.energy.todayKwh)} · {formatDuration(metrics.energy.todaySeconds)}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted shrink-0">This month</span>
              <span className="font-mono text-right truncate">
                <span className="font-semibold text-primary">
                  {formatEur(metrics.energy.monthCostEur)}
                </span>
                <span className="ml-1.5 text-dim">
                  {formatKwh(metrics.energy.monthKwh)} · {formatDuration(metrics.energy.monthSeconds)}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted shrink-0">Projection</span>
              <span className="font-mono text-right flex flex-wrap items-center justify-end gap-x-1.5">
                <span className="font-semibold text-primary">
                  {formatEur(metrics.energy.projectedDayCostEur)}/d ·{' '}
                  {formatEur(metrics.energy.projectedMonthCostEur)}/mo
                </span>
                <span className="text-dim">{metrics.energy.pricePerKwh} €/kWh ·</span>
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
                  className="underline text-body hover:text-primary transition-colors"
                >
                  Rate
                </button>
              </span>
            </div>
          </div>

          {showSettings && (
            <form
              onSubmit={handleSaveSettings}
              className="border-t border-default pt-3 space-y-3"
            >
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-muted mb-1">Rate (€/kWh)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={priceInput}
                    onChange={(e) => setPriceInput(e.target.value)}
                    className={`w-full ${FIELD} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-muted mb-1">System overhead (W)</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={overheadInput}
                    onChange={(e) => setOverheadInput(e.target.value)}
                    className={`w-full ${FIELD} font-mono`}
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleReset('today')}
                    className={`${COMPACT_BUTTON} gap-1 bg-elevated hover:bg-accent-soft border-default text-body`}
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset today
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleReset('month')}
                    className={`${COMPACT_BUTTON} gap-1 bg-elevated hover:bg-accent-soft border-default text-body`}
                  >
                    <RotateCcw className="w-3 h-3" />
                    Reset month
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={saving}
                  className={`${COMPACT_BUTTON} border-transparent bg-accent hover:bg-accent-hover font-semibold text-on-accent`}
                >
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </form>
          )}

          <div className="border-t border-default pt-4 space-y-3.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted">CPU</span>
                <span className="font-mono">
                  <span className="font-semibold text-primary">
                    {metrics.cpu.usagePercent !== null
                      ? `${metrics.cpu.usagePercent.toFixed(0)}%`
                      : '—'}
                  </span>
                  <span className="ml-1.5 text-dim">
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
                className="h-1.5 w-full rounded-full bg-elevated overflow-hidden"
              >
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, metrics.cpu.usagePercent ?? 0))}%` }}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted">RAM</span>
                <span className="font-mono">
                  <span className="font-semibold text-primary">
                    {metrics.memory.usedPercent.toFixed(0)}%
                  </span>
                  <span className="ml-1.5 text-dim">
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
                className="h-1.5 w-full rounded-full bg-elevated overflow-hidden"
              >
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, metrics.memory.usedPercent))}%` }}
                />
              </div>
            </div>

            {(tempEntries.length > 0 || metrics.fanRpm !== null) && (
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted shrink-0">Temp / Fan</span>
                <span className="font-mono flex flex-wrap items-center justify-end gap-x-1.5">
                  {tempEntries.map((item, idx) => (
                    <span key={item.name} className="inline-flex items-center gap-1.5">
                      {idx > 0 && <span className="text-dim">·</span>}
                      <span className={tempColor(item.value)}>
                        {item.name} {item.value.toFixed(0)}°
                      </span>
                    </span>
                  ))}
                  {metrics.fanRpm !== null && (
                    <>
                      {tempEntries.length > 0 && <span className="text-dim">·</span>}
                      <span className="text-muted">{metrics.fanRpm} RPM</span>
                    </>
                  )}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted shrink-0">Power supply</span>
              {metrics.battery.present ? (
                <span className="font-mono text-right truncate">
                  <span className="font-semibold text-primary">
                    {metrics.battery.capacityPercent !== null
                      ? `${metrics.battery.capacityPercent}%`
                      : '—'}
                  </span>
                  {metrics.battery.status && (
                    <span className="ml-1.5 text-muted">{metrics.battery.status}</span>
                  )}
                  <span className="ml-1.5 text-dim">
                    · {metrics.battery.acOnline ? 'AC connected' : 'On battery'}
                  </span>
                </span>
              ) : (
                <span className="font-mono text-body">AC direct</span>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
