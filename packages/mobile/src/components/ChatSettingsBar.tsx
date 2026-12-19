import { useState } from 'react';
import type {
  AgentType,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  UpdateSessionRequest,
} from '@shellgui/shared';
import { Check, ChevronDown, Globe, Terminal, X } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';
import { cycleEffort, effortLabel, effortsFor } from '../effort';

type McpMode = 'default' | 'none' | 'custom';

export interface QuickCommand {
  id: string;
  label: string;
  command: string;
  description: string;
  group: 'Session & Status' | 'Workflows & Agents';
  mode: 'send' | 'insert';
}

const COMMAND_GROUPS: readonly QuickCommand['group'][] = [
  'Session & Status',
  'Workflows & Agents',
];

const QUICK_COMMANDS: Record<AgentType, QuickCommand[]> = {
  claude: [
    {
      id: 'compact',
      label: '/compact',
      command: '/compact',
      description: 'Compact conversation to free context window',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'context',
      label: '/context',
      command: '/context',
      description: 'Inspect current context window usage',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'usage',
      label: '/usage',
      command: '/usage',
      description: 'Show plan usage and rate limits',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'cost',
      label: '/cost',
      command: '/cost',
      description: 'Show token usage and session cost',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'permissions',
      label: '/permissions',
      command: '/permissions',
      description: 'View or update tool permissions',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'status',
      label: '/status',
      command: '/status',
      description: 'Show session, model, and account status',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'btw',
      label: '/btw',
      command: '/btw ',
      description: 'Ask a quick side question without derailing',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'plan',
      label: '/plan',
      command: '/plan ',
      description: 'Plan a complex task step-by-step',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'review',
      label: '/review',
      command: '/review ',
      description: 'Review current diff or pull request',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'team-lead',
      label: '/team-lead',
      command: '/team-lead ',
      description: 'Orchestrate multi-model tasks with subagents',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'artifact',
      label: '/artifact',
      command: '/artifact ',
      description: 'Create or update a structured artifact',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'subagent',
      label: 'Subagent',
      command: 'Use a subagent to ',
      description: 'Delegate an isolated task to a subagent',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
  ],
  agy: [
    {
      id: 'compact',
      label: '/compact',
      command: '/compact',
      description: 'Compact conversation to free context window',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'usage',
      label: '/usage',
      command: '/usage',
      description: 'Show account usage and quota',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'context',
      label: '/context',
      command: '/context',
      description: 'Inspect current context usage',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'permissions',
      label: '/permissions',
      command: '/permissions',
      description: 'View or update tool permissions',
      group: 'Session & Status',
      mode: 'send',
    },
    {
      id: 'btw',
      label: '/btw',
      command: '/btw ',
      description: 'Ask a quick side question',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'plan',
      label: '/plan',
      command: '/plan ',
      description: 'Step-by-step planning before execution',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'artifact',
      label: '/artifact',
      command: '/artifact ',
      description: 'Create or update a structured artifact',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'boost',
      label: '/boost',
      command: '/boost ',
      description: 'Deep thinking, strategic plan, and rigorous verification',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'teamwork',
      label: '/teamwork',
      command: '/teamwork ',
      description: 'Delegate across a team of autonomous agents',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'grill-me',
      label: '/grill-me',
      command: '/grill-me ',
      description: 'Interactive interview to resolve design decisions',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'goal',
      label: '/goal',
      command: '/goal ',
      description: 'Autonomous long-running goal loop',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'learn',
      label: '/learn',
      command: '/learn ',
      description: 'Persist a setup or correction for future tasks',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'schedule',
      label: '/schedule',
      command: '/schedule ',
      description: 'Set a one-shot timer or recurring schedule',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
    {
      id: 'subagent',
      label: 'Subagent',
      command: 'Use a subagent to ',
      description: 'Delegate an isolated task to a subagent',
      group: 'Workflows & Agents',
      mode: 'insert',
    },
  ],
};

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
  const [showModels, setShowModels] = useState(false);
  const [showMcp, setShowMcp] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [loadingMcp, setLoadingMcp] = useState(false);
  const [draftMcpMode, setDraftMcpMode] = useState<McpMode>('default');
  const [draftCustomMcps, setDraftCustomMcps] = useState<string[]>([]);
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

  const openMcp = async () => {
    const mode: McpMode =
      enabledMcps === undefined ? 'default' : enabledMcps.length === 0 ? 'none' : 'custom';
    setDraftMcpMode(mode);
    setDraftCustomMcps(enabledMcps ? [...enabledMcps].sort() : []);
    setShowMcp(true);
    setMcpError(null);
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

  const save = async (changes: UpdateSessionRequest) => {
    setSaving(true);
    onError(null);
    try {
      const saved = await client.updateSession(sessionId, changes);
      if ('model' in saved) setModel(saved.model);
      if (typeof saved.chrome === 'boolean') setChrome(saved.chrome);
      if ('effort' in saved) {
        setEffort(saved.effort);
      } else if ('effort' in changes) {
        setEffort(changes.effort ?? undefined);
      }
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
    } catch (err) {
      onError((err as Error).message || 'Failed to update chat settings');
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
      try {
        const list = await client.listModels(agent);
        setAvailable(list);
        levels = effortsFor(list.models, model);
      } catch (err) {
        onError((err as Error).message || 'Failed to load models');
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

  const applyMcp = () => {
    setShowMcp(false);
    if (draftMcpMode === 'default') {
      void save({ enabledMcps: null });
    } else if (draftMcpMode === 'none') {
      void save({ enabledMcps: [] });
    } else {
      void save({ enabledMcps: [...draftCustomMcps].sort() });
    }
  };

  const modelLabel = model
    ? (available?.models.find((m) => m.value === model)?.label ?? model)
    : 'Default model';
  const groups = [...new Set(available?.models.map((m) => m.group))];

  const effortText = effortLabel(effort);
  const skillsText = disableSkills ? 'Off' : 'On';
  const mcpText =
    enabledMcps === undefined
      ? 'Default'
      : enabledMcps.length === 0
        ? 'Off'
        : `${enabledMcps.length}`;

  const chipClass = (active: boolean) =>
    `shrink-0 inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs transition-colors disabled:opacity-50 ${
      active
        ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
        : 'bg-[#21201e] border-white/[0.08] text-zinc-300'
    }`;

  return (
    <div className="flex items-center gap-1.5 px-3 py-2 bg-[#171715] overflow-x-auto">
      <button
        type="button"
        onClick={openModels}
        disabled={locked}
        aria-label={`Model: ${modelLabel}`}
        className="shrink-0 max-w-[42vw] inline-flex items-center gap-1 rounded-full bg-[#21201e] border border-white/[0.08] px-3 py-1.5 text-xs text-zinc-300 disabled:opacity-50"
      >
        <span className="truncate">{modelLabel}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0 text-zinc-500" />
      </button>

      <button
        type="button"
        onClick={() => void changeEffort()}
        disabled={locked || efforts.length === 0}
        aria-label={`Effort: ${effortText}`}
        className={chipClass(Boolean(effort))}
      >
        Effort: {effortText}
      </button>

      <button
        type="button"
        onClick={() => void save({ disableSkills: !disableSkills })}
        disabled={locked}
        aria-label={`Skills: ${skillsText}`}
        className={chipClass(disableSkills)}
      >
        Skills: {skillsText}
      </button>

      <button
        type="button"
        onClick={() => void openMcp()}
        disabled={locked}
        aria-label={`MCP: ${mcpText}`}
        className={chipClass(enabledMcps !== undefined)}
      >
        <span>MCP: {mcpText}</span>
        <ChevronDown className="w-3 h-3 shrink-0 opacity-60" />
      </button>

      {onSelectCommand && (
        <button
          type="button"
          onClick={() => setShowCommands(true)}
          aria-label="Commands"
          className="shrink-0 inline-flex items-center gap-1 rounded-full bg-[#21201e] border border-white/[0.08] px-3 py-1.5 text-xs text-zinc-300 transition-colors"
        >
          <Terminal className="w-3 h-3 shrink-0 opacity-70" />
          <span>Commands</span>
          <ChevronDown className="w-3 h-3 shrink-0 opacity-60" />
        </button>
      )}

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
          <div className="w-full max-w-lg mx-auto rounded-t-2xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-4 pb-6 safe-bottom space-y-3 shadow-2xl">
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
                className="w-9 h-9 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {listError && <p className="text-xs text-red-400">{listError}</p>}
            {!available && !listError && <p className="text-xs text-zinc-500">Loading models...</p>}

            <div className="max-h-[60vh] overflow-y-auto space-y-3">
              <button
                type="button"
                aria-pressed={!model}
                disabled={locked}
                onClick={() => {
                  setShowModels(false);
                  void save({ model: null });
                }}
                className="w-full flex items-center gap-2.5 rounded-xl bg-[#171715] border border-white/[0.06] px-3.5 py-2.5 text-left text-sm text-zinc-200 disabled:opacity-50"
              >
                <span className="flex-1 min-w-0">
                  <span className="block truncate">Default model (auto)</span>
                  <span className="block truncate text-xs text-zinc-500">
                    Use the agent&apos;s default model
                  </span>
                </span>
                {!model && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
              </button>
              {groups.map((group) => (
                <section key={group}>
                  <h3 className="mb-1.5 text-xs font-medium text-zinc-400">{group}</h3>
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

      {showMcp && (
        <div
          role="dialog"
          aria-label="Configure MCP"
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-2xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-4 pb-6 safe-bottom space-y-3.5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold text-[#f4f3ee]">Session MCP</h2>
                <p className="text-xs text-zinc-500">Applies from the next message</p>
              </div>
              <button
                type="button"
                onClick={() => setShowMcp(false)}
                aria-label="Close"
                className="w-9 h-9 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-5 h-5" />
              </button>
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
                  className={`rounded-lg py-2 text-xs font-medium border text-center transition-colors ${
                    draftMcpMode === mode
                      ? 'bg-[#d97757]/15 border-[#d97757] text-[#e8967a]'
                      : 'bg-[#171715] border-white/[0.08] text-zinc-300'
                  }`}
                >
                  {mode === 'default' ? 'Default' : mode === 'none' ? 'Off' : 'Custom'}
                </button>
              ))}
            </div>

            {mcpError && <p className="text-xs text-red-400">{mcpError}</p>}

            {draftMcpMode === 'custom' && (
              <div className="max-h-56 overflow-y-auto rounded-xl bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                {loadingMcp ? (
                  <p className="px-3.5 py-3 text-xs text-zinc-500 text-center">Loading MCP servers...</p>
                ) : !extensions || extensions.mcps.length === 0 ? (
                  <p className="px-3.5 py-3 text-xs text-zinc-500 text-center">No MCP servers configured</p>
                ) : (
                  extensions.mcps.map((m) => {
                    const checked = draftCustomMcps.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => toggleDraftMcp(m.id)}
                        className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs text-zinc-200 hover:bg-white/[0.03]"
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
              disabled={locked}
              onClick={applyMcp}
              className="w-full rounded-xl bg-[#d97757] hover:bg-[#e08364] disabled:opacity-50 py-3 text-sm font-semibold text-white transition-all"
            >
              Apply
            </button>
          </div>
        </div>
      )}

      {showCommands && onSelectCommand && (
        <div
          role="dialog"
          aria-label="Quick commands"
          className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-xs"
        >
          <div className="w-full max-w-lg mx-auto rounded-t-2xl bg-[#21201e] border-t border-white/[0.08] px-5 pt-4 pb-6 safe-bottom space-y-3 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold text-[#f4f3ee]">Quick commands</h2>
                <p className="text-xs text-zinc-500">
                  Send or insert {agent} CLI commands
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCommands(false)}
                aria-label="Close"
                className="w-9 h-9 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="max-h-[60vh] overflow-y-auto space-y-4">
              {COMMAND_GROUPS.map((group) => {
                const items = QUICK_COMMANDS[agent].filter((cmd) => cmd.group === group);
                if (items.length === 0) return null;
                return (
                  <section key={group}>
                    <h3 className="mb-1.5 text-xs font-medium text-zinc-400">{group}</h3>
                    <div className="rounded-xl overflow-hidden bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
                      {items.map((cmd) => (
                        <button
                          key={cmd.id}
                          type="button"
                          onClick={() => {
                            setShowCommands(false);
                            onSelectCommand(cmd.command, cmd.mode);
                          }}
                          className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left hover:bg-white/[0.03]"
                        >
                          <span className="flex-1 min-w-0">
                            <span className="block font-mono font-semibold text-sm text-zinc-200 truncate">
                              {cmd.label}
                            </span>
                            <span className="block text-xs text-zinc-500 truncate">
                              {cmd.description}
                            </span>
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                              cmd.mode === 'send'
                                ? 'bg-[#d97757]/15 border-[#d97757]/40 text-[#e8967a]'
                                : 'bg-white/[0.04] border-white/[0.08] text-zinc-400'
                            }`}
                          >
                            {cmd.mode === 'send' ? 'Send' : 'Insert'}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
