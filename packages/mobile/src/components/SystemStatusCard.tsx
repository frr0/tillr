import { useCallback, useEffect, useState } from 'react';
import type { SystemMetricsResponse } from '@shellgui/shared';
import {
  Activity,
  BatteryCharging,
  Cpu,
  Flame,
  HardDrive,
  Plug,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Wind,
  Zap,
} from 'lucide-react';
import { ShellGuiClient, type ConnectionConfig } from '../api/client';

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
  if (days > 0) return `${days}g ${hours}h`;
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
      const client = new ShellGuiClient(config);
      const data = await client.getSystemMetrics();
      setMetrics(data);
      setError(null);
      setPriceInput((prev) => (showSettings ? prev : String(data.energy.pricePerKwh)));
      setOverheadInput((prev) => (showSettings ? prev : String(data.power.overheadWatts)));
    } catch (err) {
      setError((err as Error).message || 'Impossibile leggere i dati del PC');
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
      setError('Inserisci valori numerici validi (>= 0).');
      return;
    }
    setSaving(true);
    try {
      const client = new ShellGuiClient(config);
      const updated = await client.updateEnergySettings({
        pricePerKwh: price,
        overheadWatts: overhead,
      });
      setMetrics(updated);
      setError(null);
      setShowSettings(false);
    } catch (err) {
      setError((err as Error).message || 'Salvataggio fallito');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async (scope: 'today' | 'month') => {
    setSaving(true);
    try {
      const client = new ShellGuiClient(config);
      const updated = await client.updateEnergySettings({ reset: scope });
      setMetrics(updated);
      setError(null);
    } catch (err) {
      setError((err as Error).message || 'Azzeramento fallito');
    } finally {
      setSaving(false);
    }
  };

  const powerSourceLabel =
    metrics?.power.source === 'battery-discharge'
      ? 'Batteria'
      : metrics?.power.source === 'apu-ppt'
        ? `APU ${metrics.power.apuWatts?.toFixed(1) ?? '?'}W + ${metrics.power.overheadWatts}W`
        : 'Stima base';

  return (
    <div
      data-testid="system-status-card"
      className="rounded-xl bg-[#21201e] border border-white/[0.06] p-4 space-y-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#d97757] shrink-0" />
            <span className="text-sm font-medium text-[#f4f3ee]">Stato PC & Consumi</span>
          </div>
          {metrics && (
            <p className="text-[11px] font-mono text-zinc-500 truncate mt-0.5">
              {metrics.hostname} · up {formatDuration(metrics.uptimeSeconds)}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              if (!showSettings && metrics) {
                setPriceInput(String(metrics.energy.pricePerKwh));
                setOverheadInput(String(metrics.power.overheadWatts));
              }
              setShowSettings((v) => !v);
            }}
            aria-label="Impostazioni tariffa"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
              showSettings
                ? 'bg-[#d97757]/20 border-[#d97757]/40 text-[#e8967a]'
                : 'bg-[#2a2926] hover:bg-[#33322e] border-white/[0.08] text-zinc-200'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Tariffa
          </button>
          <button
            type="button"
            onClick={() => void fetchMetrics()}
            disabled={loading}
            aria-label="Aggiorna stato PC"
            className="inline-flex items-center gap-1 rounded-lg bg-[#2a2926] hover:bg-[#33322e] disabled:opacity-50 border border-white/[0.08] px-2.5 py-1.5 text-xs font-medium text-zinc-200"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-[#d97757]' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <p className="text-xs text-red-300 text-center bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
          {error}
        </p>
      )}

      {showSettings && (
        <form
          onSubmit={handleSaveSettings}
          className="rounded-xl bg-[#191816] border border-white/[0.06] p-3 space-y-3"
        >
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-zinc-400 mb-1">Tariffa (€/kWh)</label>
              <input
                type="text"
                inputMode="decimal"
                value={priceInput}
                onChange={(e) => setPriceInput(e.target.value)}
                className="w-full rounded-lg bg-[#21201e] border border-zinc-800 px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-[#d97757]/60"
              />
            </div>
            <div>
              <label className="block text-[11px] text-zinc-400 mb-1">Overhead sistema (W)</label>
              <input
                type="text"
                inputMode="decimal"
                value={overheadInput}
                onChange={(e) => setOverheadInput(e.target.value)}
                className="w-full rounded-lg bg-[#21201e] border border-zinc-800 px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-[#d97757]/60"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleReset('today')}
                className="inline-flex items-center gap-1 rounded-lg bg-[#2a2926] hover:bg-[#33322e] border border-white/[0.06] px-2.5 py-1.5 text-[11px] text-zinc-300"
              >
                <RotateCcw className="w-3 h-3" />
                Azzera oggi
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleReset('month')}
                className="inline-flex items-center gap-1 rounded-lg bg-[#2a2926] hover:bg-[#33322e] border border-white/[0.06] px-2.5 py-1.5 text-[11px] text-zinc-300"
              >
                <RotateCcw className="w-3 h-3" />
                Azzera mese
              </button>
            </div>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-[#d97757] hover:bg-[#e08364] disabled:opacity-50 px-3 py-1.5 text-xs font-semibold text-white"
            >
              {saving ? 'Salvo...' : 'Salva'}
            </button>
          </div>
        </form>
      )}

      {!metrics && !error && (
        <p className="text-xs text-zinc-500 font-mono">Lettura sensori PC...</p>
      )}

      {metrics && (
        <>
          {/* Energy & Cost */}
          <div className="rounded-xl bg-[#191816] border border-white/[0.06] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                <Zap className="w-3.5 h-3.5 text-amber-400" />
                <span>Potenza stimata</span>
              </div>
              <div className="text-right">
                <span className="text-sm font-mono font-semibold text-[#f4f3ee]">
                  {metrics.power.currentWatts.toFixed(1)} W
                </span>
                <span className="ml-1.5 text-[10px] font-mono text-zinc-500">
                  ({powerSourceLabel})
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg bg-[#21201e] border border-white/[0.04] p-2.5 text-center">
                <div className="text-[11px] text-zinc-400">Oggi</div>
                <div className="text-base font-mono font-semibold text-[#f4f3ee] mt-0.5">
                  {formatEur(metrics.energy.todayCostEur)}
                </div>
                <div className="text-[11px] font-mono text-zinc-500">
                  {formatKwh(metrics.energy.todayKwh)} · {formatDuration(metrics.energy.todaySeconds)}
                </div>
              </div>
              <div className="rounded-lg bg-[#21201e] border border-white/[0.04] p-2.5 text-center">
                <div className="text-[11px] text-zinc-400">Questo mese</div>
                <div className="text-base font-mono font-semibold text-[#f4f3ee] mt-0.5">
                  {formatEur(metrics.energy.monthCostEur)}
                </div>
                <div className="text-[11px] font-mono text-zinc-500">
                  {formatKwh(metrics.energy.monthKwh)} · {formatDuration(metrics.energy.monthSeconds)}
                </div>
              </div>
            </div>

            <p className="text-[11px] font-mono text-zinc-500 text-center">
              Proiezione 24/7: {formatEur(metrics.energy.projectedDayCostEur)}/g ·{' '}
              {formatEur(metrics.energy.projectedMonthCostEur)}/mese ({metrics.energy.pricePerKwh}{' '}
              €/kWh)
            </p>
          </div>

          {/* Hardware Grid */}
          <div className="grid grid-cols-2 gap-2">
            {/* CPU */}
            <div className="rounded-xl bg-[#191816] border border-white/[0.06] p-2.5 space-y-1.5 text-center">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span className="inline-flex items-center gap-1">
                  <Cpu className="w-3.5 h-3.5 text-[#d97757]" />
                  CPU
                </span>
                <span className="font-mono text-zinc-200 font-medium">
                  {metrics.cpu.usagePercent !== null ? `${metrics.cpu.usagePercent.toFixed(0)}%` : '—'}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
                <div
                  className="h-full bg-[#d97757] transition-all"
                  style={{ width: `${Math.min(100, metrics.cpu.usagePercent ?? 0)}%` }}
                />
              </div>
              <div className="text-[10px] font-mono text-zinc-500">
                {metrics.cpu.cores} core · load {metrics.cpu.loadAvg[0].toFixed(2)}
              </div>
            </div>

            {/* RAM */}
            <div className="rounded-xl bg-[#191816] border border-white/[0.06] p-2.5 space-y-1.5 text-center">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span className="inline-flex items-center gap-1">
                  <HardDrive className="w-3.5 h-3.5 text-sky-400" />
                  RAM
                </span>
                <span className="font-mono text-zinc-200 font-medium">
                  {metrics.memory.usedPercent.toFixed(0)}%
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
                <div
                  className="h-full bg-sky-400 transition-all"
                  style={{ width: `${Math.min(100, metrics.memory.usedPercent)}%` }}
                />
              </div>
              <div className="text-[10px] font-mono text-zinc-500">
                {formatGiB(metrics.memory.usedBytes)} / {formatGiB(metrics.memory.totalBytes)}
              </div>
            </div>

            {/* Temperatures & Fan */}
            <div className="rounded-xl bg-[#191816] border border-white/[0.06] p-2.5 space-y-1 text-center">
              <div className="flex items-center justify-center gap-1 text-[11px] text-zinc-400">
                <Flame className="w-3.5 h-3.5 text-orange-400" />
                <span>Temperature</span>
              </div>
              <div className="flex flex-wrap justify-center gap-x-2.5 gap-y-0.5 text-[11px] font-mono">
                <span className={tempColor(metrics.temperatures.cpuC)}>
                  CPU {metrics.temperatures.cpuC !== null ? `${metrics.temperatures.cpuC.toFixed(0)}°` : '—'}
                </span>
                <span className={tempColor(metrics.temperatures.gpuC)}>
                  GPU {metrics.temperatures.gpuC !== null ? `${metrics.temperatures.gpuC.toFixed(0)}°` : '—'}
                </span>
                <span className={tempColor(metrics.temperatures.nvmeC)}>
                  SSD {metrics.temperatures.nvmeC !== null ? `${metrics.temperatures.nvmeC.toFixed(0)}°` : '—'}
                </span>
              </div>
              {metrics.fanRpm !== null && (
                <div className="inline-flex items-center justify-center gap-1 text-[10px] font-mono text-zinc-500">
                  <Wind className="w-3 h-3" />
                  {metrics.fanRpm} RPM
                </div>
              )}
            </div>

            {/* Power / Battery */}
            <div className="rounded-xl bg-[#191816] border border-white/[0.06] p-2.5 space-y-1 text-center">
              <div className="flex items-center justify-center gap-1 text-[11px] text-zinc-400">
                {metrics.battery.present ? (
                  <BatteryCharging className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Plug className="w-3.5 h-3.5 text-emerald-400" />
                )}
                <span>Alimentazione</span>
              </div>
              {metrics.battery.present ? (
                <>
                  <div className="text-xs font-mono text-zinc-200 font-medium">
                    {metrics.battery.capacityPercent !== null
                      ? `${metrics.battery.capacityPercent}%`
                      : '—'}{' '}
                    <span className="text-[11px] text-zinc-400 font-normal">
                      {metrics.battery.status ?? ''}
                    </span>
                  </div>
                  <div className="text-[10px] font-mono text-zinc-500">
                    {metrics.battery.acOnline ? 'AC collegato' : 'A batteria'}
                  </div>
                </>
              ) : (
                <div className="text-xs font-mono text-zinc-300">AC diretto</div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
