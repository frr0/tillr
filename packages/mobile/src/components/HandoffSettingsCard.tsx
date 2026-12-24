import { useEffect, useRef, useState } from 'react';
import type { HandoffConfigResponse, HandoffMode } from '@tillr/shared';
import { TillrClient, type ConnectionConfig } from '../api/client';

const MODES: ReadonlyArray<{ id: HandoffMode; label: string; hint: string }> = [
  { id: 'off', label: 'Off', hint: 'Never suggest a handoff.' },
  { id: 'ask', label: 'Ask', hint: 'Offer a fresh chat when the context grows large.' },
  { id: 'auto', label: 'Auto', hint: 'Hand off automatically when the context grows large.' },
];

const MIN_PCT = 10;
const MAX_PCT = 95;

interface HandoffSettingsCardProps {
  config: ConnectionConfig | null;
  /** Test seam / reuse: skips building a client from the connection config. */
  client?: TillrClient;
}

/** "Auto handoff" daemon-wide setting: mode, context threshold and (read-only) vault path. */
export function HandoffSettingsCard({ config, client: injected }: HandoffSettingsCardProps) {
  const [client] = useState<TillrClient | null>(() => {
    if (injected) return injected;
    if (!config?.host || !config?.token) return null;
    try {
      return new TillrClient(config);
    } catch {
      return null;
    }
  });
  const [cfg, setCfg] = useState<HandoffConfigResponse | null>(null);
  const [threshold, setThreshold] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    if (!client || loaded.current) return;
    loaded.current = true;
    client
      .getHandoffConfig()
      .then((res) => {
        setCfg(res);
        setThreshold(String(res.thresholdPct));
      })
      .catch((err) => setError((err as Error).message || 'Failed to load handoff settings'));
  }, [client]);

  if (!client) {
    return (
      <p className="text-sm text-zinc-400">
        Connect to your daemon to configure auto handoff.
      </p>
    );
  }

  const save = async (patch: { mode?: HandoffMode; thresholdPct?: number }) => {
    setSaving(true);
    setError(null);
    try {
      const res = await client.putHandoffConfig(patch);
      setCfg(res);
      setThreshold(String(res.thresholdPct));
    } catch (err) {
      setError((err as Error).message || 'Failed to save handoff settings');
    } finally {
      setSaving(false);
    }
  };

  const parsed = Number(threshold);
  const thresholdValid = Number.isInteger(parsed) && parsed >= MIN_PCT && parsed <= MAX_PCT;
  const mode = cfg?.mode;

  return (
    <div data-testid="handoff-settings-card" className="space-y-4">
      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-[#f4f4f5]">Handoff</h3>
          <p className="mt-1 text-xs text-zinc-400">
            When the context is large, continue in a fresh chat that starts from a short note saved to Obsidian.
          </p>
        </div>

        <div role="radiogroup" aria-label="Auto handoff mode" className="grid grid-cols-3 gap-2">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              disabled={!cfg || saving}
              onClick={() => void save({ mode: m.id })}
              className={`rounded-lg px-3 py-2 text-xs font-medium border transition-colors disabled:opacity-50 ${
                mode === m.id
                  ? 'bg-zinc-100 text-[#0a0a0b] border-zinc-100'
                  : 'border-white/[0.12] text-zinc-300 hover:bg-white/[0.06]'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
        {mode && <p className="text-xs text-zinc-500">{MODES.find((m) => m.id === mode)?.hint}</p>}
      </div>

      <div className="space-y-2 border-t border-white/[0.06] pt-4">
        <label
          htmlFor="handoff-threshold"
          className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
        >
          Context threshold (%)
        </label>
        <div className="flex items-center gap-2">
          <input
            id="handoff-threshold"
            type="number"
            inputMode="numeric"
            min={MIN_PCT}
            max={MAX_PCT}
            value={threshold}
            disabled={!cfg || saving}
            onChange={(e) => setThreshold(e.target.value)}
            className="w-24 rounded-lg bg-[#141417] border border-white/[0.1] px-3 py-2 text-sm text-[#f4f4f5] focus:outline-none focus:border-white/[0.25] disabled:opacity-50"
          />
          <span className="text-xs text-zinc-500">%</span>
          <button
            type="button"
            disabled={!cfg || saving || !thresholdValid || parsed === cfg.thresholdPct}
            onClick={() => void save({ thresholdPct: parsed })}
            className="rounded-lg bg-zinc-100 text-[#0a0a0b] text-xs font-medium px-4 py-2 active:scale-95 disabled:opacity-50 transition-all"
          >
            Save
          </button>
        </div>
        <p className="text-xs text-zinc-500">Between {MIN_PCT} and {MAX_PCT}.</p>
      </div>

      {cfg && (
        <div className="space-y-1 border-t border-white/[0.06] pt-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Obsidian vault</p>
          <p data-testid="handoff-vault-path" className="text-xs font-mono text-zinc-400 break-all">
            {cfg.vaultPath}
          </p>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
