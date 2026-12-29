import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentType,
  EffortLevel,
  ExtensionsResponse,
  ModelsResponse,
  NativeBillingMode,
  SessionSupervisorSettings,
  UpdateSessionRequest,
} from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import { Check, ChevronDown, Folder } from 'lucide-react';
import type { TillrClient } from '../api/client';
import { agentMeta, agentSubscription } from '../agents';
import { NATIVE_MODELS_UNAVAILABLE, nativeBillingLabel } from '../nativeBilling';
import { WorktreeBadge } from './WorktreeBadge';
import { AgentIcon } from './AgentIcon';
import { cycleEffort, effortsFor } from '../effort';
import { BottomSheet } from './BottomSheet';
import { EffortChip } from './EffortChip';
import { OptionsChip } from './OptionsChip';
import { derivePreset, OptionsSheet, type McpMode } from './OptionsSheet';
import {
  DEFAULT_SUPERVISOR,
  SupervisorSection,
  VerifyChip,
  useProjectVerify,
  type VerifyApi,
} from './SupervisorOptions';
import type { SessionBrowser } from './useSessionBrowser';
import type { LiveVerification } from './VerificationCard';

const CHIP =
  'rounded-full h-9 inline-flex items-center gap-1 px-2 text-xs font-medium transition-colors';

type SettingsSheet = 'models' | 'options';

/** Latest `session_settings` event of this chat; `seq` tells two equal ones apart. */
export interface LiveSessionSettings {
  seq: number;
  model?: string;
  effort?: EffortLevel;
  effortPending: boolean;
}

interface ChatSettingsBarProps {
  client: TillrClient;
  sessionId: string;
  agent: AgentType;
  /** Project name shown as an informational chip. */
  projectName?: string;
  /** The chat runs in a session worktree of the project. */
  worktree?: boolean;
  /** Browser grant of the chat; applied through its own endpoint, not `updateSession`. */
  browser?: SessionBrowser;
  initialModel?: string;
  initialChrome: boolean;
  initialEffort?: EffortLevel;
  initialEffortPending?: boolean;
  liveSettings?: LiveSessionSettings | null;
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
  /** Settings other than effort and verification are locked while a turn is running. */
  disabled: boolean;
  onError: (message: string | null) => void;
  /** Opens a sheet from outside (slash commands); a new `seq` re-triggers it. */
  openRequest?: { sheet: 'models' | 'options'; seq: number } | null;
  /** When set, the agent icon becomes a button that starts a subscription handoff. */
  onChangeSubscription?: () => void;
  /** Called whenever the session's live model changes after saving settings. */
  onModelChange?: (model: string | undefined) => void;
}

export function ChatSettingsBar({
  client,
  sessionId,
  agent,
  projectName,
  worktree,
  browser,
  initialModel,
  initialChrome,
  initialEffort,
  initialEffortPending = false,
  liveSettings = null,
  initialDisableSkills = false,
  initialSafeMode = false,
  initialEnabledMcps,
  initialSupervisor,
  initialBillingMode,
  projectPath,
  liveVerification = null,
  disabled,
  onError,
  openRequest = null,
  onChangeSubscription,
  onModelChange,
}: ChatSettingsBarProps) {
  const [model, setModel] = useState(initialModel);
  const [chrome, setChrome] = useState(initialChrome);
  const [effort, setEffort] = useState<EffortLevel | undefined>(initialEffort);
  const [effortPending, setEffortPending] = useState(initialEffortPending);
  // Effort changes are optimistic: the ref is the latest local choice, `confirmed` the daemon's.
  const effortRef = useRef(initialEffort);
  const confirmedRef = useRef({ effort: initialEffort, pending: initialEffortPending });
  const choiceRef = useRef(0);
  const effortQueuedRef = useRef(false);
  const busyRef = useRef(0);
  // The effort request on the wire, with the latest event from its own echo onwards.
  const inFlightRef = useRef<{ target?: EffortLevel; event?: LiveSessionSettings } | null>(null);
  // A failed request leaves the daemon state uncertain: send the queued choice anyway.
  const resendRef = useRef(false);
  const tailRef = useRef<Promise<void> | null>(null);
  const modelsLoadRef = useRef<Promise<ModelsResponse> | null>(null);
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

  const openRequestSeq = openRequest?.seq;
  const openRequestSheet = openRequest?.sheet;
  useEffect(() => {
    if (!openRequestSeq || locked) return;
    if (openRequestSheet === 'models') void openModels();
    else if (openRequestSheet === 'options') void openOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequestSeq]);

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

  const setLocalEffort = (next: EffortLevel | undefined) => {
    effortRef.current = next;
    setEffort(next);
  };

  /** Runs session updates one at a time, so responses arrive in the order of the choices. */
  const enqueue = <T,>(job: () => Promise<T>): Promise<T> => {
    busyRef.current += 1;
    const counted = () =>
      job().finally(() => {
        busyRef.current -= 1;
      });
    const run = tailRef.current ? tailRef.current.then(counted) : counted();
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      if (tailRef.current === tail) tailRef.current = null;
    });
    tailRef.current = tail;
    return run;
  };

  const save = (changes: UpdateSessionRequest): Promise<boolean> => {
    setSaving(true);
    setSheetError(null);
    onError(null);
    const touchesEffort = 'effort' in changes;
    if (touchesEffort) {
      choiceRef.current += 1;
      effortRef.current = changes.effort ?? undefined;
    }
    const choice = choiceRef.current;
    return enqueue(async () => {
    try {
      const saved = await client.updateSession(sessionId, changes);
      // The response holds every setting; a missing model or effort means "default".
      setModel(saved.model);
      onModelChange?.(saved.model);
      confirmedRef.current = { effort: saved.effort, pending: Boolean(saved.effortPending) };
      // A newer tap on the chip wins over this response.
      if (choice === choiceRef.current) {
        setLocalEffort(saved.effort);
        setEffortPending(Boolean(saved.effortPending));
      }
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
      if (touchesEffort && choice === choiceRef.current) setLocalEffort(confirmedRef.current.effort);
      setSheetError(msg);
      onError(msg);
      return false;
    } finally {
      setSaving(false);
    }
    });
  };

  const sendEffort = async () => {
    effortQueuedRef.current = false;
    const resend = resendRef.current;
    resendRef.current = false;
    const target = effortRef.current;
    const choice = choiceRef.current;
    if (!resend && target === confirmedRef.current.effort) {
      setEffortPending(confirmedRef.current.pending);
      return;
    }
    const request: NonNullable<typeof inFlightRef.current> = { target };
    inFlightRef.current = request;
    try {
      const saved = await client.updateSession(sessionId, { effort: target ?? null });
      // Events since our echo are fresher than the response: turn ended, or another client.
      const { event } = request;
      const effort = event ? event.effort : saved.effort;
      const pending = event ? event.effortPending : Boolean(saved.effortPending);
      confirmedRef.current = { effort, pending };
      if (choice !== choiceRef.current) return;
      setLocalEffort(effort);
      setEffortPending(pending);
    } catch (err) {
      if (choice !== choiceRef.current) {
        resendRef.current = effortQueuedRef.current;
        return;
      }
      setLocalEffort(confirmedRef.current.effort);
      setEffortPending(confirmedRef.current.pending);
      const msg = (err as Error).message || 'Failed to update effort';
      setSheetError(msg);
      onError(msg);
    } finally {
      inFlightRef.current = null;
    }
  };

  const isOpencode = agent === 'opencode';
  const isNative = agent === 'native';
  const noEffort = isOpencode || isNative || agent === 'copilot';
  // OpenCode and Native have no effort levels; OpenCode also has no safe mode or Chrome.
  const efforts = noEffort ? [] : effortsFor(available?.models, model);

  /** Shared by concurrent callers; a failed load is retried by the next one. */
  const loadModels = () => {
    modelsLoadRef.current ??= (async () => listModels())().catch((err) => {
      modelsLoadRef.current = null;
      throw err;
    });
    return modelsLoadRef.current;
  };

  // The levels depend on the selected model: the chip stays hidden until they are known.
  const needsModels = !noEffort && Boolean(model) && !available;
  useEffect(() => {
    if (!needsModels || typeof client.listModels !== 'function') return;
    let cancelled = false;
    loadModels().then(
      (list) => {
        if (!cancelled) setAvailable(list);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsModels]);

  const changeEffort = async () => {
    let levels = efforts;
    if (model && !available) {
      setSheetError(null);
      try {
        const list = await loadModels();
        setAvailable(list);
        levels = effortsFor(list.models, model);
      } catch (err) {
        const msg = (err as Error).message || 'Failed to load models';
        setSheetError(msg);
        onError(msg);
        return;
      }
    }
    if (levels.length === 0) return;
    setSheetError(null);
    onError(null);
    choiceRef.current += 1;
    setLocalEffort(cycleEffort(effortRef.current, levels));
    if (effortQueuedRef.current) return;
    effortQueuedRef.current = true;
    void enqueue(sendEffort);
  };

  const liveSeq = liveSettings?.seq;
  useEffect(() => {
    if (!liveSettings) return;
    setModel(liveSettings.model);
    onModelChange?.(liveSettings.model);
    // While a request is pending, its response settles the effort.
    if (busyRef.current > 0) {
      const request = inFlightRef.current;
      if (request && (request.event || liveSettings.effort === request.target)) {
        request.event = liveSettings;
      }
      return;
    }
    confirmedRef.current = { effort: liveSettings.effort, pending: liveSettings.effortPending };
    setLocalEffort(liveSettings.effort);
    setEffortPending(liveSettings.effortPending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSeq]);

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
    : DEFAULT_MODEL_TITLE;
  const shownModels = visibleModels(available, model);
  const groups = [...new Set(shownModels.map((m) => m.group))];

  const overrideCount =
    (!noEffort && effort ? 1 : 0) +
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
          aria-label={`Project: ${projectName}${worktree ? ' (worktree)' : ''}`}
          title={worktree ? `${projectName} (worktree)` : projectName}
          className={`${CHIP} shrink-0 text-zinc-300`}
        >
          <Folder className="w-3.5 h-3.5 text-amber-300/80 shrink-0" />
          {/* Very narrow phones have no room for it; the label above still says it. */}
          {worktree && <WorktreeBadge className="hidden min-[400px]:inline" />}
        </span>
      )}
      {onChangeSubscription ? (
        <button
          type="button"
          onClick={onChangeSubscription}
          aria-label={`Subscription: ${agentMeta(agent).label}`}
          title={`${agentSubscription(agent)} — change subscription`}
          className="h-9 inline-flex items-center gap-0.5 px-2 rounded-full text-zinc-100 hover:bg-white/[0.06] transition-all active:scale-95 shrink-0"
        >
          <AgentIcon agent={agent} className={`w-3.5 h-3.5 ${agentMeta(agent).text}`} />
          <ChevronDown className="w-3 h-3 shrink-0 text-zinc-500" />
        </button>
      ) : (
        <span
          role="img"
          aria-label={`Agent: ${agent}`}
          title={agentMeta(agent).label}
          className="w-8 h-9 inline-flex items-center justify-center shrink-0 rounded-full text-zinc-100"
        >
          <AgentIcon agent={agent} className={`w-3.5 h-3.5 ${agentMeta(agent).text}`} />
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

      {efforts.length > 0 && (!model || available) && (
        <EffortChip effort={effort} pending={effortPending} onCycle={() => void changeEffort()} />
      )}

      <OptionsChip
        customized={overrideCount > 0}
        disabled={locked}
        ariaLabel={optionsAriaLabel}
        onClick={() => void openOptions()}
      />

      {supervisor?.enabled && <VerifyChip live={liveVerification} />}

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
            <span className="block truncate font-medium">{DEFAULT_MODEL_TITLE}</span>
            <span className="block truncate text-xs text-zinc-500">
              {defaultModelDescription(available)}
            </span>
          </span>
          {!model && <Check className="w-4 h-4 text-accent shrink-0" />}
        </button>
        {groups.map((group) => (
          <section key={group}>
            <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              {group}
            </h3>
            <div className="rounded-xl overflow-hidden bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
              {shownModels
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
                    {m.value === model && <Check className="w-4 h-4 text-accent shrink-0" />}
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
        effortLocked={false}
        disableSkills={disableSkills}
        onToggleSkills={() => void save({ disableSkills: !disableSkills })}
        safeMode={safeMode}
        onToggleSafeMode={() => void save({ safeMode: !safeMode })}
        chrome={chrome}
        onToggleChrome={() => void save({ chrome: !chrome })}
        browser={browser}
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
        summary={
          isNative || supervisor?.enabled ? (
            <div className="flex flex-wrap items-center gap-2">
              {isNative && (
                <span
                  role="img"
                  aria-label={`Billing: ${nativeBillingLabel(initialBillingMode)}`}
                  title="Billing mode is fixed at creation"
                  className="h-9 inline-flex items-center rounded-full px-3 text-[11px] font-medium text-zinc-300 bg-white/[0.06]"
                >
                  {nativeBillingLabel(initialBillingMode)}
                </span>
              )}
              {supervisor?.enabled && <VerifyChip live={liveVerification} />}
            </div>
          ) : undefined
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

        </>,
        document.body,
      )}
    </div>
  );
}
