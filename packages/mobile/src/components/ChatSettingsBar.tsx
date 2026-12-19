import { useState } from 'react';
import type {
  AgentType,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  UpdateSessionRequest,
} from '@shellgui/shared';
import { Check, ChevronDown, Globe, SlidersHorizontal, Terminal } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';
import { cycleEffort, effortLabel, effortsFor } from '../effort';
import { BottomSheet } from './BottomSheet';
import {
  COMMAND_GROUPS,
  CommandsSheet,
  QUICK_COMMANDS,
  type QuickCommand,
} from './CommandsSheet';

export { COMMAND_GROUPS, CommandsSheet, QUICK_COMMANDS, type QuickCommand };

type McpMode = 'default' | 'none' | 'custom';
type SettingsSheet = 'models' | 'options' | 'commands';

interface ChatSettingsBarProps {
  client: ShellGuiClient;
  sessionId: string;
  agent: AgentType;
  initialModel?: string;
  initialChrome: boolean;
  initialEffort?: EffortLevel;
  initialDisableSkills?: boolean;
  initialEnabledMcps?: string[];
  /** Settings are locked while a turn is running. */
  disabled: boolean;
  onError: (message: string | null) => void;
  onSelectCommand?: (command: string, mode: 'send' | 'insert') => void;
}

export function ChatSettingsBar({
  client,
  sessionId,
  agent,
  initialModel,
  initialChrome,
  initialEffort,
  initialDisableSkills = false,
  initialEnabledMcps,
  disabled,
  onError,
  onSelectCommand,
}: ChatSettingsBarProps) {
  const [model, setModel] = useState(initialModel);
  const [chrome, setChrome] = useState(initialChrome);
  const [effort, setEffort] = useState<EffortLevel | undefined>(initialEffort);
  const [disableSkills, setDisableSkills] = useState(initialDisableSkills);
  const [enabledMcps, setEnabledMcps] = useState<string[] | undefined>(initialEnabledMcps);
  const [available, setAvailable] = useState<ModelsResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [activeSheet, setActiveSheet] = useState<SettingsSheet | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [loadingMcp, setLoadingMcp] = useState(false);
  const [draftMcpMode, setDraftMcpMode] = useState<McpMode>('default');
  const [draftCustomMcps, setDraftCustomMcps] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const locked = disabled || saving;

  const closeSheet = () => {
    setActiveSheet(null);
    setSheetError(null);
  };

  const openModels = async () => {
    setActiveSheet('models');
    setListError(null);
    setSheetError(null);
    try {
      setAvailable(await client.listModels(agent));
    } catch (err) {
      setListError((err as Error).message || 'Failed to load models');
    }
  };

  const openOptions = async () => {
    const mode: McpMode =
      enabledMcps === undefined ? 'default' : enabledMcps.length === 0 ? 'none' : 'custom';
    setDraftMcpMode(mode);
    setDraftCustomMcps(enabledMcps ? [...enabledMcps].sort() : []);
    setActiveSheet('options');
    setMcpError(null);
    setSheetError(null);
    if (!client.getExtensions) return;
    setLoadingMcp(true);
    try {
      const res = await client.getExtensions(agent);
      setExtensions(res);
    } catch (err) {
      setMcpError((err as Error).message || 'Failed to load MCP servers');
    } finally {
      setLoadingMcp(false);
    }
  };

  const save = async (changes: UpdateSessionRequest): Promise<boolean> => {
    setSaving(true);
    setSheetError(null);
    onError(null);
    try {
      const saved = await client.updateSession(sessionId, changes);
      // The response holds every setting; a missing model or effort means "default".
      setModel(saved.model);
      setEffort(saved.effort);
      if (typeof saved.chrome === 'boolean') setChrome(saved.chrome);
      if (typeof saved.disableSkills === 'boolean') {
        setDisableSkills(saved.disableSkills);
      } else if (typeof changes.disableSkills === 'boolean') {
        setDisableSkills(changes.disableSkills);
      }
      if ('enabledMcps' in saved) {
        setEnabledMcps(saved.enabledMcps);
      } else if ('enabledMcps' in changes) {
        setEnabledMcps(changes.enabledMcps === null ? undefined : changes.enabledMcps);
      }
      return true;
    } catch (err) {
      const msg = (err as Error).message || 'Failed to update chat settings';
      setSheetError(msg);
      onError(msg);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const efforts = effortsFor(available?.models, model);

  const changeEffort = async () => {
    let levels = efforts;
    if (model && !available) {
      // The list is loaded lazily, but the levels depend on the selected model.
      setSaving(true);
      setSheetError(null);
      try {
        const list = await client.listModels(agent);
        setAvailable(list);
        levels = effortsFor(list.models, model);
      } catch (err) {
        const msg = (err as Error).message || 'Failed to load models';
        setSheetError(msg);
        onError(msg);
        return;
      } finally {
        setSaving(false);
      }
      if (levels.length === 0) return;
    }
    await save({ effort: cycleEffort(effort, levels) ?? null });
  };

  const toggleDraftMcp = (id: string) => {
    setDraftMcpMode('custom');
    setDraftCustomMcps((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id].sort(),
    );
  };

  const savedMcpMode: McpMode =
    enabledMcps === undefined ? 'default' : enabledMcps.length === 0 ? 'none' : 'custom';
  const savedCustomMcps = enabledMcps ? [...enabledMcps].sort() : [];
  const mcpDirty =
    draftMcpMode !== savedMcpMode ||
    (draftMcpMode === 'custom' &&
      (draftCustomMcps.length !== savedCustomMcps.length ||
        draftCustomMcps.some((id, idx) => id !== savedCustomMcps[idx])));

  const applyMcp = async () => {
    if (!mcpDirty) return;
    let ok = false;
    if (draftMcpMode === 'default') {
      ok = await save({ enabledMcps: null });
    } else if (draftMcpMode === 'none') {
      ok = await save({ enabledMcps: [] });
    } else {
      ok = await save({ enabledMcps: [...draftCustomMcps].sort() });
    }
    if (ok) {
      closeSheet();
    }
  };

  const modelLabel = model
    ? (available?.models.find((m) => m.value === model)?.label ?? model)
    : 'Auto model';
  const groups = [...new Set(available?.models.map((m) => m.group))];

  const effortText = effortLabel(effort);
  const skillsText = disableSkills ? 'Off' : 'On';
  const mcpText =
    enabledMcps === undefined
      ? 'Default'
      : enabledMcps.length === 0
        ? 'Off'
        : `${enabledMcps.length}`;
  const overrideCount =
    (effort ? 1 : 0) +
    (disableSkills ? 1 : 0) +
    (enabledMcps !== undefined ? 1 : 0) +
    (agent === 'claude' && chrome ? 1 : 0);

  const optionsAriaLabel =
    overrideCount > 0
      ? `Options, ${overrideCount} ${overrideCount === 1 ? 'override' : 'overrides'}`
      : 'Options';

  const pillClass = (active: boolean) =>
    `px-3 py-1.5 rounded-full text-[11px] font-medium border text-center transition-colors disabled:opacity-50 ${
      active
        ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
        : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
    }`;

  return (
    <div className="flex items-center gap-1.5 px-3 py-2 bg-[#171715]">
      <button
        type="button"
        onClick={openModels}
        disabled={locked}
        aria-label={`Model: ${modelLabel}`}
        className={`flex-1 min-w-0 h-9 inline-flex items-center justify-between gap-1.5 rounded-full px-3 text-xs font-medium border transition-colors disabled:opacity-50 ${
          model
            ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#f4f3ee]'
            : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
        }`}
      >
        <span className="truncate">{modelLabel}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-zinc-500" />
      </button>

      <button
        type="button"
        onClick={() => void openOptions()}
        disabled={locked}
        aria-label={optionsAriaLabel}
        className={`shrink-0 h-9 inline-flex items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors disabled:opacity-50 ${
          activeSheet === 'options' || overrideCount > 0
            ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#e8967a]'
            : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
        }`}
      >
        <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
        <span>Options</span>
        {overrideCount > 0 && (
          <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-[#d97757]/25 text-[10px] font-semibold text-[#e8967a]">
            {overrideCount}
          </span>
        )}
      </button>

      {onSelectCommand && (
        <button
          type="button"
          onClick={() => {
            setSheetError(null);
            setActiveSheet('commands');
          }}
          aria-label="Commands"
          className={`shrink-0 h-9 inline-flex items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors ${
            activeSheet === 'commands'
              ? 'bg-[#d97757]/12 border-[#d97757]/55 text-[#e8967a]'
              : 'bg-[#21201e] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
          }`}
        >
          <Terminal className="w-3.5 h-3.5 shrink-0 opacity-80" />
          <span>Commands</span>
        </button>
      )}

      <BottomSheet
        open={activeSheet === 'models'}
        onClose={closeSheet}
        title="Choose model"
        subtitle={available?.plan ?? `Available to your ${agent} account`}
        bodyClassName="space-y-3"
      >
        {listError && <p className="text-xs text-red-400">{listError}</p>}
        {!available && !listError && <p className="text-xs text-zinc-500">Loading models...</p>}

        <button
          type="button"
          aria-pressed={!model}
          disabled={locked}
          onClick={() => {
            closeSheet();
            void save({ model: null });
          }}
          className="w-full flex items-center gap-2.5 rounded-xl bg-[#171715] border border-white/[0.06] px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/[0.03] disabled:opacity-50"
        >
          <span className="flex-1 min-w-0">
            <span className="block truncate font-medium">Auto model</span>
            <span className="block truncate text-xs text-zinc-500">
              Use the agent&apos;s default model
            </span>
          </span>
          {!model && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
        </button>
        {groups.map((group) => (
          <section key={group}>
            <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              {group}
            </h3>
            <div className="rounded-xl overflow-hidden bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
              {available?.models
                .filter((m) => m.group === group)
                .map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    aria-pressed={m.value === model}
                    disabled={locked}
                    onClick={() => {
                      setActiveSheet(null);
                      void save({ model: m.value });
                    }}
                    className="w-full flex items-center gap-2.5 px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/[0.03] disabled:opacity-50"
                  >
                    <span className="flex-1 min-w-0">
                      <span className="block truncate font-medium">{m.label}</span>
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
      </BottomSheet>

      <BottomSheet
        open={activeSheet === 'options'}
        onClose={closeSheet}
        title="Options"
        subtitle={
          agent === 'claude'
            ? 'Configure effort, skills, MCP, and Chrome'
            : 'Configure effort, skills, and MCP'
        }
        bodyClassName="space-y-4"
      >
        {sheetError && (
          <div
            role="alert"
            className="rounded-xl bg-red-500/12 border border-red-500/25 px-3 py-2 text-xs text-red-300"
          >
            {sheetError}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void changeEffort()}
            disabled={locked || efforts.length === 0}
            aria-label={`Effort: ${effortText}`}
            className={pillClass(Boolean(effort))}
          >
            Effort: {effortText}
          </button>

          <button
            type="button"
            onClick={() => void save({ disableSkills: !disableSkills })}
            disabled={locked}
            aria-label={`Skills: ${skillsText}`}
            className={pillClass(disableSkills)}
          >
            Skills: {skillsText}
          </button>
        </div>

        {agent === 'claude' && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-[#171715] border border-white/[0.06] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                <Globe className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                <span>Chrome {chrome ? 'on' : 'off'}</span>
              </div>
              {chrome && (
                <p className="text-[11px] text-amber-300 mt-0.5">Uses your logins</p>
              )}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={chrome}
              aria-label="Chrome"
              onClick={() => void save({ chrome: !chrome })}
              disabled={locked}
              className={pillClass(chrome)}
            >
              {chrome ? 'On' : 'Off'}
            </button>
          </div>
        )}

        <div className="rounded-xl bg-[#171715] border border-white/[0.06] p-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-zinc-300">Session MCP</span>
            <span className="text-[11px] text-zinc-400">MCP: {mcpText}</span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {(['default', 'none', 'custom'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  if (mode === 'custom' && draftMcpMode !== 'custom' && extensions) {
                    setDraftCustomMcps(
                      extensions.mcps.filter((m) => m.enabled).map((m) => m.id).sort(),
                    );
                  }
                  setDraftMcpMode(mode);
                }}
                className={pillClass(draftMcpMode === mode)}
              >
                {mode === 'default' ? 'Default' : mode === 'none' ? 'Off' : 'Custom'}
              </button>
            ))}
          </div>

          {mcpError && <p className="text-xs text-red-400">{mcpError}</p>}

          {draftMcpMode === 'custom' && (
            <div className="rounded-xl bg-[#21201e] border border-white/[0.06] divide-y divide-white/[0.04] overflow-hidden">
              {loadingMcp ? (
                <p className="px-4 py-3.5 text-xs text-zinc-500 text-center">Loading MCP servers...</p>
              ) : !extensions || extensions.mcps.length === 0 ? (
                <p className="px-4 py-3.5 text-xs text-zinc-500 text-center">No MCP servers configured</p>
              ) : (
                extensions.mcps.map((m) => {
                  const checked = draftCustomMcps.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => toggleDraftMcp(m.id)}
                      className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs text-zinc-200 hover:bg-white/[0.03]"
                    >
                      <span className="truncate">{m.name}</span>
                      <span
                        className={`w-4 h-4 rounded-md flex items-center justify-center border shrink-0 ${
                          checked
                            ? 'bg-[#d97757] border-[#d97757] text-white'
                            : 'border-zinc-600'
                        }`}
                      >
                        {checked && <Check className="w-3 h-3" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          <button
            type="button"
            disabled={locked || !mcpDirty}
            onClick={() => void applyMcp()}
            className="w-full rounded-full bg-[#d97757] hover:bg-[#e08364] disabled:opacity-50 py-2 text-xs font-semibold text-white transition-all"
          >
            Apply
          </button>
        </div>
      </BottomSheet>

      {onSelectCommand && (
        <CommandsSheet
          open={activeSheet === 'commands'}
          onClose={closeSheet}
          agent={agent}
          onSelectCommand={onSelectCommand}
        />
      )}
    </div>
  );
}
