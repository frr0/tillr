import { useState } from 'react';
import type { AgentType, ModelsResponse, UpdateSessionRequest } from '@shellgui/shared';
import { Check, ChevronDown, Globe, X } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';

interface ChatSettingsBarProps {
  client: ShellGuiClient;
  sessionId: string;
  agent: AgentType;
  initialModel?: string;
  initialChrome: boolean;
  /** Settings are locked while a turn is running. */
  disabled: boolean;
  onError: (message: string | null) => void;
}

export function ChatSettingsBar({
  client,
  sessionId,
  agent,
  initialModel,
  initialChrome,
  disabled,
  onError,
}: ChatSettingsBarProps) {
  const [model, setModel] = useState(initialModel);
  const [chrome, setChrome] = useState(initialChrome);
  const [available, setAvailable] = useState<ModelsResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const locked = disabled || saving;

  const openModels = async () => {
    setShowModels(true);
    setListError(null);
    try {
      setAvailable(await client.listModels(agent));
    } catch (err) {
      setListError((err as Error).message || 'Failed to load models');
    }
  };

  const save = async (changes: UpdateSessionRequest) => {
    setSaving(true);
    onError(null);
    try {
      const saved = await client.updateSession(sessionId, changes);
      setModel(saved.model);
      setChrome(saved.chrome);
    } catch (err) {
      onError((err as Error).message || 'Failed to update chat settings');
    } finally {
      setSaving(false);
    }
  };

  const modelLabel = model
    ? (available?.models.find((m) => m.value === model)?.label ?? model)
    : 'Default model';
  const groups = [...new Set(available?.models.map((m) => m.group))];

  return (
    <div className="flex items-center gap-2 px-4 py-2 bg-[#171715]">
      <button
        type="button"
        onClick={openModels}
        disabled={locked}
        aria-label={`Model: ${modelLabel}`}
        className="min-w-0 inline-flex items-center gap-1 rounded-full bg-[#21201e] border border-white/[0.08] px-3 py-1.5 text-xs text-zinc-300 disabled:opacity-50"
      >
        <span className="truncate">{modelLabel}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-zinc-500" />
      </button>

      {agent === 'claude' && (
        <button
          type="button"
          role="switch"
          aria-checked={chrome}
          aria-label="Chrome"
          onClick={() => save({ chrome: !chrome })}
          disabled={locked}
          className={`shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs disabled:opacity-50 ${
            chrome
              ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
              : 'bg-[#21201e] border-white/[0.08] text-zinc-400'
          }`}
        >
          <Globe className="w-3.5 h-3.5" />
          Chrome {chrome ? 'on' : 'off'}
        </button>
      )}
      {chrome && (
        <span className="shrink-0 text-[11px] text-amber-300">Uses your logins</span>
      )}

      {showModels && (
        <div
          role="dialog"
          aria-label="Choose model"
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-3xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-4 pb-6 safe-bottom space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold text-[#f4f3ee]">Choose model</h2>
                <p className="text-xs text-zinc-500">
                  {available?.plan ?? `Available to your ${agent} account`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowModels(false)}
                aria-label="Close"
                className="w-9 h-9 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {listError && <p className="text-xs text-red-400">{listError}</p>}
            {!available && !listError && <p className="text-xs text-zinc-500">Loading models...</p>}

            <div className="max-h-[60vh] overflow-y-auto space-y-3">
              {groups.map((group) => (
                <section key={group}>
                  <h3 className="mb-1.5 text-xs font-medium text-zinc-400">{group}</h3>
                  <div className="rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                    {available?.models
                      .filter((m) => m.group === group)
                      .map((m) => (
                        <button
                          key={m.value}
                          type="button"
                          aria-pressed={m.value === model}
                          disabled={locked}
                          onClick={() => {
                            setShowModels(false);
                            void save({ model: m.value });
                          }}
                          className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left text-sm text-zinc-200 disabled:opacity-50"
                        >
                          <span className="flex-1 min-w-0">
                            <span className="block truncate">{m.label}</span>
                            {m.description && (
                              <span className="block truncate text-xs text-zinc-500">{m.description}</span>
                            )}
                          </span>
                          {m.value === model && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
                        </button>
                      ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
