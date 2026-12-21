import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentType,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  NativeBillingMode,
  SessionSupervisorSettings,
  UpdateSessionRequest,
} from '@shellgui/shared';
import { Check, ChevronDown, Folder, SlidersHorizontal, Terminal } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';
import { agentMeta } from '../agents';
import { NATIVE_MODELS_UNAVAILABLE, nativeBillingLabel } from '../nativeBilling';
import { AgentIcon } from './AgentIcon';
import { cycleEffort, effortsFor } from '../effort';
import { BottomSheet } from './BottomSheet';
import {
  COMMAND_GROUPS,
  CommandsSheet,
  QUICK_COMMANDS,
  type QuickCommand,
} from './CommandsSheet';
import { derivePreset, OptionsSheet, type McpMode } from './OptionsSheet';
import {
  DEFAULT_SUPERVISOR,
  SupervisorSection,
  useProjectVerify,
  VerifyChip,
  type VerifyApi,
} from './SupervisorOptions';
import type { LiveVerification } from './VerificationCard';

export { COMMAND_GROUPS, CommandsSheet, QUICK_COMMANDS, type QuickCommand };

const CHIP =
  'rounded-full h-9 inline-flex items-center gap-1 px-2 text-xs font-medium transition-colors';

type SettingsSheet = 'models' | 'options' | 'commands';

interface ChatSettingsBarProps {
  client: ShellGuiClient;
  sessionId: string;
  agent: AgentType;
  /** Project name shown as an informational chip. */
  projectName?: string;
  initialModel?: string;
  initialChrome: boolean;
  initialEffort?: EffortLevel;
  initialDisableSkills?: boolean;
  initialSafeMode?: boolean;
  initialEnabledMcps?: string[];
  /** Supervisor settings of the session; fetched on mount when absent. */
  initialSupervisor?: SessionSupervisorSettings;
  /** Native only: billing mode fixed at session creation. */
  initialBillingMode?: NativeBillingMode;
  /** Project folder whose verification checks apply. */
  projectPath?: string;
  /** Latest supervisor state, shown on the Verify chip. */
  liveVerification?: LiveVerification | null;
  /** Settings are locked while a turn is running. */
  disabled: boolean;
  onError: (message: string | null) => void;
  onSelectCommand?: (command: string, mode: 'send' | 'insert') => void;
  /** Optional image attach button rendered before Options and Commands. */
  attachButton?: ReactNode;
}

export function ChatSettingsBar({
  client,
  sessionId,
  agent,
  projectName,
  initialModel,
  initialChrome,
  initialEffort,
  initialDisableSkills = false,
  initialSafeMode = false,
  initialEnabledMcps,
  initialSupervisor,
  initialBillingMode,
  projectPath,
  liveVerification = null,
  disabled,
  onError,
  onSelectCommand,
  attachButton,
}: ChatSettingsBarProps) {
  const [model, setModel] = useState(initialModel);
  const [chrome, setChrome] = useState(initialChrome);
  const [effort, setEffort] = useState<EffortLevel | undefined>(initialEffort);
  const [disableSkills, setDisableSkills] = useState(initialDisableSkills);
  const [safeMode, setSafeMode] = useState(initialSafeMode);
  const [enabledMcps, setEnabledMcps] = useState<string[] | undefined>(initialEnabledMcps);
  const [available, setAvailable] = useState<ModelsResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [activeSheet, setActiveSheet] = useState<SettingsSheet | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [extensions, setExtensions] = useState<ExtensionsResponse | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const [loadingExt, setLoadingExt] = useState(false);
  const [togglingExtId, setTogglingExtId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const locked = disabled || saving;
  const [supervisor, setSupervisor] = useState<SessionSupervisorSettings | null>(initialSupervisor ?? null);
  const [supervisorBusy, setSupervisorBusy] = useState(false);
  const [supervisorError, setSupervisorError] = useState<string | null>(null);
  const verifyApi = useMemo<VerifyApi | undefined>(
    () =>
      typeof client.getProjectVerify === 'function' && typeof client.putProjectVerify === 'function'
        ? {
            getProjectVerify: (path) => client.getProjectVerify(path),
            putProjectVerify: (path, settings) => client.putProjectVerify(path, settings),
          }
        : undefined,
    [client],
  );
  const {
    verify,
    error: verifyError,
    loading: verifyLoading,
    setVerify,
    reload: reloadVerify,
  } = useProjectVerify(verifyApi, projectPath, activeSheet === 'options');

  const [supervisorLoadSeq, setSupervisorLoadSeq] = useState(0);
  const [supervisorLoadError, setSupervisorLoadError] = useState<string | null>(null);
  useEffect(() => {
    if (supervisor || typeof client.getSupervisor !== 'function') return;
    let cancelled = false;
    setSupervisorLoadError(null);
    client
      .getSupervisor(sessionId)
      .then((res) => {
        if (!cancelled) setSupervisor(res);
      })
      .catch((err: Error) => {
        if (!cancelled) setSupervisorLoadError(err.message || 'Failed to load verification settings');
      });
    return () => {
      cancelled = true;
    };
    // Fetch once per session (or on retry) when the initial value is missing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, sessionId, supervisorLoadSeq]);

  // Supervisor changes use their own endpoint: they never restart the CLI process,
  // so they stay available while a turn is running.
  const changeSupervisor = async (changes: Partial<SessionSupervisorSettings>) => {
    setSupervisorBusy(true);
    setSupervisorError(null);
    try {
      setSupervisor(await client.patchSupervisor(sessionId, changes));
    } catch (err) {
      setSupervisorError((err as Error).message || 'Failed to update verification settings');
    } finally {
      setSupervisorBusy(false);
    }
  };

  const closeSheet = () => {
    setActiveSheet(null);
    setSheetError(null);
  };

  const listModels = () =>
    initialBillingMode
      ? client.listModels(agent, { billingMode: initialBillingMode })
      : client.listModels(agent);

  const openModels = async () => {
    setActiveSheet('models');
    setListError(null);
    setSheetError(null);
    try {
      setAvailable(await listModels());
    } catch (err) {
      setListError(
        agent === 'native'
          ? NATIVE_MODELS_UNAVAILABLE
          : (err as Error).message || 'Failed to load models',
      );
    }
  };

  const openOptions = async () => {
    setActiveSheet('options');
    setExtError(null);
    setSheetError(null);
    if (!client.getExtensions) return;
    setLoadingExt(true);
    try {
      const res = await client.getExtensions(agent);
      setExtensions(res);
    } catch (err) {
      setExtError((err as Error).message || 'Failed to load MCP servers');
    } finally {
      setLoadingExt(false);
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
      if (typeof saved.safeMode === 'boolean') {
        setSafeMode(saved.safeMode);
      } else if (typeof changes.safeMode === 'boolean') {
        setSafeMode(changes.safeMode);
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

  const isOpencode = agent === 'opencode';
  const isNative = agent === 'native';
  // OpenCode and Native have no effort levels; OpenCode also has no safe mode or Chrome.
  const efforts = isOpencode || isNative ? [] : effortsFor(available?.models, model);

  const changeEffort = async () => {
    let levels = efforts;
    if (model && !available) {
      // The list is loaded lazily, but the levels depend on the selected model.
      setSaving(true);
      setSheetError(null);
      try {
        const list = await listModels();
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

  const mcpMode: McpMode =
    enabledMcps === undefined ? 'default' : enabledMcps.length === 0 ? 'none' : 'custom';
  const selectedMcps = enabledMcps ? [...enabledMcps].sort() : [];
  const preset = derivePreset({ agent, effort, disableSkills, safeMode, mcpMode });

  const applyPreset = (next: 'full' | 'lite') => {
    if (isOpencode) {
      void save(
        next === 'full'
          ? { disableSkills: false, enabledMcps: null }
          : { disableSkills: true, enabledMcps: [] },
      );
    } else if (isNative) {
      void save(
        next === 'full'
          ? { disableSkills: false, safeMode: false, enabledMcps: null }
          : { disableSkills: true, safeMode: false, enabledMcps: [] },
      );
    } else if (next === 'full') {
      void save({ effort: null, disableSkills: false, safeMode: false, enabledMcps: null });
    } else {
      void save({ effort: 'low', disableSkills: true, safeMode: false, enabledMcps: [] });
    }
  };

  const selectMcpMode = (next: 'default' | 'none') => {
    if (next === 'default') {
      if (mcpMode === 'default') return;
      void save({ enabledMcps: null });
    } else {
      if (mcpMode === 'none') return;
      void save({ enabledMcps: [] });
    }
  };

  const toggleMcp = (id: string) => {
    const base =
      mcpMode === 'custom'
        ? selectedMcps
        : mcpMode === 'default'
          ? (extensions?.mcps.filter((m) => m.enabled).map((m) => m.id) ?? [])
          : [];
    const next = base.includes(id)
      ? base.filter((item) => item !== id)
      : [...base, id].sort();
    void save({ enabledMcps: next });
  };

  const handleToggleGlobalExt = async (kind: 'mcp' | 'plugin', id: string, enabled: boolean) => {
    if (!client.toggleExtension || togglingExtId) return;
    setTogglingExtId(`${kind}:${id}`);
    setExtError(null);
    try {
      const updated = await client.toggleExtension({ agent, kind, id, enabled });
      setExtensions(updated);
    } catch (err) {
      setExtError((err as Error).message || 'Failed to update extension');
    } finally {
      setTogglingExtId(null);
    }
  };

  const modelLabel = model
    ? (available?.models.find((m) => m.value === model)?.label ?? model)
    : 'Auto model';
  const groups = [...new Set(available?.models.map((m) => m.group))];

  const overrideCount =
    (!isOpencode && !isNative && effort ? 1 : 0) +
    (disableSkills ? 1 : 0) +
    (!isOpencode && safeMode ? 1 : 0) +
    (enabledMcps !== undefined ? 1 : 0) +
    (agent === 'claude' && chrome ? 1 : 0);

  const optionsAriaLabel =
    overrideCount > 0
      ? `Options, ${overrideCount} ${overrideCount === 1 ? 'override' : 'overrides'}`
      : 'Options';

  return (
    <div className="flex flex-nowrap items-center gap-1 min-w-0">
      {projectName && (
        <span
          role="img"
          aria-label={`Project: ${projectName}`}
          title={projectName}
          className={`${CHIP} shrink-0 text-zinc-300`}
        >
          <Folder className="w-3.5 h-3.5 text-amber-300/80 shrink-0" />
        </span>
      )}
      <span
        role="img"
        aria-label={`Agent: ${agent}`}
        title={agentMeta(agent).label}
        className="w-8 h-9 inline-flex items-center justify-center shrink-0 rounded-full text-zinc-100"
      >
        <AgentIcon agent={agent} className={`w-3.5 h-3.5 ${agentMeta(agent).text}`} />
      </span>

      {isNative && (
        <span
          role="img"
          aria-label={`Billing: ${nativeBillingLabel(initialBillingMode)}`}
          title="Billing mode is fixed at creation"
          className="h-9 shrink-0 inline-flex items-center rounded-full px-2 text-[11px] font-medium text-zinc-300 bg-white/[0.06]"
        >
          {nativeBillingLabel(initialBillingMode)}
        </span>
      )}

      <button
        type="button"
        onClick={openModels}
        disabled={locked}
        aria-label={`Model: ${modelLabel}`}
        className={`${CHIP} min-w-0 shrink max-w-[10.5rem] overflow-hidden disabled:opacity-50 ${
          model
            ? 'text-[#f4f4f5] hover:text-white'
            : 'text-zinc-400 hover:text-zinc-100'
        }`}
      >
        <span className="truncate">{modelLabel}</span>
        <ChevronDown className="w-3 h-3 shrink-0 text-zinc-500" />
      </button>

      {supervisor?.enabled && (
        <VerifyChip live={liveVerification} onClick={() => void openOptions()} />
      )}

      <div className="ml-auto flex items-center gap-0.5 shrink-0">
        {attachButton}

        <button
          type="button"
          onClick={() => void openOptions()}
          disabled={locked}
          aria-label={optionsAriaLabel}
          title={optionsAriaLabel}
          className={`relative w-9 h-9 rounded-full inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-50 ${
            activeSheet === 'options' || overrideCount > 0
              ? 'bg-violet-500/15 ring-1 ring-violet-400/30 text-violet-300/85'
              : 'text-violet-300/85 hover:bg-white/[0.06]'
          }`}
        >
          <SlidersHorizontal className="w-4 h-4 shrink-0" />
          {overrideCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 inline-flex items-center justify-center min-w-[15px] h-[15px] px-1 rounded-full bg-violet-500/30 border border-violet-400/40 text-[9px] font-semibold text-violet-200 leading-none">
              {overrideCount}
            </span>
          )}
        </button>

        {onSelectCommand && !isNative && (
          <button
            type="button"
            onClick={() => {
              setSheetError(null);
              setActiveSheet('commands');
            }}
            aria-label="Commands"
            title="Commands"
            className={`w-9 h-9 rounded-full inline-flex items-center justify-center shrink-0 transition-colors ${
              activeSheet === 'commands'
                ? 'bg-emerald-500/15 ring-1 ring-emerald-400/30 text-emerald-300/85'
                : 'text-emerald-300/85 hover:bg-white/[0.06]'
            }`}
          >
            <Terminal className="w-4 h-4 shrink-0" />
          </button>
        )}
      </div>

      {/* Sheets are portaled: the Composer has a backdrop-filter that would trap position: fixed. */}
      {createPortal(
        <>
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
          className="w-full flex items-center gap-2.5 rounded-xl bg-[#0a0a0b] border border-white/[0.06] px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/[0.03] disabled:opacity-50"
        >
          <span className="flex-1 min-w-0">
            <span className="block truncate font-medium">Auto model</span>
            <span className="block truncate text-xs text-zinc-500">
              Use the agent&apos;s default model
            </span>
          </span>
          {!model && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
        </button>
        {groups.map((group) => (
          <section key={group}>
            <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              {group}
            </h3>
            <div className="rounded-xl overflow-hidden bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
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
                    {m.value === model && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
                  </button>
                ))}
            </div>
          </section>
        ))}
      </BottomSheet>

      <OptionsSheet
        open={activeSheet === 'options'}
        onClose={closeSheet}
        mode="active"
        agent={agent}
        locked={locked}
        error={sheetError}
        preset={preset}
        onApplyPreset={applyPreset}
        effort={effort}
        efforts={efforts}
        onCycleEffort={() => void changeEffort()}
        disableSkills={disableSkills}
        onToggleSkills={() => void save({ disableSkills: !disableSkills })}
        safeMode={safeMode}
        onToggleSafeMode={() => void save({ safeMode: !safeMode })}
        chrome={chrome}
        onToggleChrome={() => void save({ chrome: !chrome })}
        mcpMode={mcpMode}
        selectedMcps={selectedMcps}
        onSelectMcpMode={selectMcpMode}
        onToggleMcp={toggleMcp}
        hasExtensions={typeof client.getExtensions === 'function'}
        extensions={extensions}
        loadingExtensions={loadingExt}
        extensionsError={extError}
        togglingExtId={togglingExtId}
        onToggleGlobalExtension={
          typeof client.toggleExtension === 'function'
            ? (kind, id, enabled) => void handleToggleGlobalExt(kind, id, enabled)
            : undefined
        }
        verification={
          <SupervisorSection
            agent={agent}
            projectPath={projectPath}
            api={verifyApi}
            verify={verify}
            verifyError={verifyError}
            verifyLoading={verifyLoading}
            onVerifyRetry={reloadVerify}
            onVerifyChange={(next) => {
              setVerify(next);
              // Without enabled checks the supervisor cannot run: keep the daemon flag in sync.
              if (supervisor?.enabled && !next.checks.some((c) => c.enabled)) {
                void changeSupervisor({ enabled: false });
              }
            }}
            value={supervisor ?? DEFAULT_SUPERVISOR}
            onChange={(changes) => void changeSupervisor(changes)}
            busy={supervisorBusy || !supervisor}
            error={supervisorError ?? supervisorLoadError}
            onRetryLoad={supervisorLoadError ? () => setSupervisorLoadSeq((n) => n + 1) : undefined}
          />
        }
      />

      {onSelectCommand && !isNative && (
        <CommandsSheet
          open={activeSheet === 'commands'}
          onClose={closeSheet}
          agent={agent}
          onSelectCommand={onSelectCommand}
        />
      )}
        </>,
        document.body,
      )}
    </div>
  );
}
