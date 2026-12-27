import { useEffect, useRef, useState } from 'react';
import type { TranscriptionInfo, TranscriptionModel } from '@tillr/shared';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { CONTROL, FIELD, tabClass } from './shapes';
import { ToggleSwitch } from './ToggleSwitch';

const POLL_MS = 1000;

const MODELS: ReadonlyArray<{ id: TranscriptionModel; label: string; hint: string }> = [
  { id: 'base', label: 'Base', hint: 'Faster.' },
  { id: 'small', label: 'Small', hint: 'More accurate (default).' },
];

const LANGUAGES: ReadonlyArray<[string, string]> = [
  ['auto', 'Auto-detect'],
  ['en', 'English'],
  ['it', 'Italian'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['pt', 'Portuguese'],
  ['nl', 'Dutch'],
  ['pl', 'Polish'],
  ['ru', 'Russian'],
  ['uk', 'Ukrainian'],
  ['tr', 'Turkish'],
  ['ar', 'Arabic'],
  ['hi', 'Hindi'],
  ['zh', 'Chinese'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
];

const STATE_LABEL: Record<TranscriptionInfo['state'], string> = {
  unsupported: 'Unsupported',
  not_installed: 'Not installed',
  downloading: 'Downloading',
  ready: 'Ready',
  failed: 'Download failed',
};

const size = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

function message(err: unknown): string {
  if ((err as { status?: number }).status === 404) {
    return 'Update the tillr daemon on your PC to use voice dictation.';
  }
  return (err as Error).message || 'Voice dictation request failed';
}

interface VoiceDictationSettingsCardProps {
  config: ConnectionConfig | null;
  /** Test seam / reuse: skips building a client from the connection config. */
  client?: TillrClient;
}

export function VoiceDictationSettingsCard({ config, client: injected }: VoiceDictationSettingsCardProps) {
  const [client] = useState<TillrClient | null>(() => {
    if (injected) return injected;
    if (!config?.host || !config?.token) return null;
    try {
      return new TillrClient(config);
    } catch {
      return null;
    }
  });
  const [info, setInfo] = useState<TranscriptionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pollTick, setPollTick] = useState(0);
  // Bumped by every action so that a slower, older poll cannot overwrite its result.
  const versionRef = useRef(0);

  const run = async (request: () => Promise<TranscriptionInfo>) => {
    const version = ++versionRef.current;
    setBusy(true);
    setError(null);
    try {
      const res = await request();
      if (version === versionRef.current) setInfo(res);
    } catch (err) {
      if (version === versionRef.current) setError(message(err));
    } finally {
      if (version === versionRef.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (client) void run(() => client.getTranscription());
  }, [client]);

  useEffect(() => {
    if (!client || info?.state !== 'downloading') return;
    let disposed = false;
    const timer = setTimeout(() => {
      const version = versionRef.current;
      const fresh = () => !disposed && version === versionRef.current;
      client
        .getTranscription()
        .then((res) => {
          if (!fresh()) return;
          setError(null);
          setInfo(res);
        })
        .catch((err) => fresh() && setError(message(err)))
        .finally(() => !disposed && setPollTick((n) => n + 1));
    }, POLL_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [client, info, pollTick]);

  if (!client) {
    return <p className="text-sm text-zinc-400">Connect to your daemon to configure voice dictation.</p>;
  }

  const state = info?.state;
  const downloading = state === 'downloading';
  const percent =
    info && info.downloadBytes > 0 ? Math.min(100, Math.round((info.downloadedBytes / info.downloadBytes) * 100)) : 0;
  const locked = busy || downloading;
  const action = `${CONTROL} w-full text-sm font-medium active:scale-95 disabled:opacity-50 transition-all`;
  const languages =
    info && !LANGUAGES.some(([code]) => code === info.language)
      ? [...LANGUAGES, [info.language, info.language] as [string, string]]
      : LANGUAGES;

  return (
    <div data-testid="voice-settings-card" className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-[#f4f4f5]">Voice dictation</h3>
        <p className="mt-1 text-xs text-zinc-400">
          Audio is transcribed locally on your PC and deleted afterwards.
        </p>
        {state && (
          <p className="mt-2 text-xs text-zinc-300">
            Status: <span className="font-semibold">{STATE_LABEL[state]}</span>
          </p>
        )}
      </div>

      {state === 'unsupported' && (
        <p className="text-sm text-zinc-400">
          No local speech engine is available for your PC's platform, so dictation cannot be used.
        </p>
      )}

      {info && state !== 'unsupported' && (
        <>
          <div className="space-y-2">
            {downloading && (
              <>
                <div
                  role="progressbar"
                  aria-label="Download progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden"
                >
                  <div className="h-full bg-zinc-100" style={{ width: `${percent}%` }} />
                </div>
                <p className="text-xs text-zinc-500">
                  {size(info.downloadedBytes)} of {size(info.downloadBytes)} ({percent}%)
                </p>
              </>
            )}
            {state === 'failed' && info.error && <p className="text-xs text-red-400 break-words">{info.error}</p>}
            {(state === 'not_installed' || state === 'failed') && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => client.installTranscription())}
                className={`${action} bg-zinc-100 text-[#0a0a0b]`}
              >
                {state === 'failed' ? 'Retry download' : 'Download'}
                {info.downloadBytes > 0 && ` (${size(info.downloadBytes)})`}
              </button>
            )}
            {(downloading || state === 'ready') && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => client.removeTranscription())}
                className={`${action} border border-white/[0.1] text-zinc-200`}
              >
                {downloading ? 'Cancel download' : 'Remove download'}
              </button>
            )}
          </div>

          <div className="space-y-2 border-t border-white/[0.06] pt-4">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Model</p>
            <div role="radiogroup" aria-label="Speech model" className="grid grid-cols-2 gap-2">
              {MODELS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={info.model === m.id}
                  disabled={locked}
                  onClick={() => void run(() => client.updateTranscriptionConfig({ model: m.id }))}
                  className={tabClass(info.model === m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-zinc-500">{MODELS.find((m) => m.id === info.model)?.hint}</p>
          </div>

          <div className="space-y-2 border-t border-white/[0.06] pt-4">
            <label
              htmlFor="voice-language"
              className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
            >
              Language
            </label>
            <select
              id="voice-language"
              value={info.language}
              disabled={locked}
              onChange={(e) => {
                const language = e.target.value;
                void run(() => client.updateTranscriptionConfig({ language }));
              }}
              className={`w-full ${FIELD}`}
            >
              {languages.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5 border-t border-white/[0.06] pt-4">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Send immediately after dictation
              </span>
              <ToggleSwitch
                checked={info.autoSend === true}
                label="Send immediately after dictation"
                disabled={locked}
                onClick={() =>
                  void run(() =>
                    client.updateTranscriptionConfig({ autoSend: !(info.autoSend === true) }),
                  )
                }
              />
            </div>
            <p className="text-xs text-zinc-500">
              Sends or queues right after you stop recording. Falls back to the draft if text or images are present, or if the time limit is reached.
            </p>
          </div>
        </>
      )}

      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
