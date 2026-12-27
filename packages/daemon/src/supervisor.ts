import { StringDecoder } from 'node:string_decoder';
import { spawn, type ChildProcess } from 'node:child_process';
import { killProcessTree, resolveShell } from './platform/shell.js';
import type { AgentType, ProjectVerifySettings, SessionSupervisorSettings, StreamEventPayload, VerificationResult } from '@tillr/shared';
import type { SessionEventContext, SessionManager } from './sessions/sessionManager.js';
import type { QuotaService } from './quota.js';
import { VerifyStore } from './verifyStore.js';

const DEFAULT_SETTINGS: SessionSupervisorSettings = { enabled: false, maxRetries: 3, quotaThresholdPct: 15 };
const CHECK_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_TAIL_LENGTH = 4 * 1024;
const WATCHDOG_MS = 10 * 60_000;

export interface CheckRunResult {
  exitCode: number;
  durationMs: number;
  outputTail: string;
}

export type CheckRunner = (command: string, cwd: string, signal: AbortSignal) => Promise<CheckRunResult>;

export interface SupervisorManager {
  addEventHook(hook: (ctx: SessionEventContext, event: StreamEventPayload) => void): () => void;
  addSessionRemovedHook?(hook: (sessionId: string) => void): () => void;
  emitSessionEvent(sessionId: string, event: StreamEventPayload): void;
  enqueueMessage(sessionId: string, text: string, images?: undefined, source?: 'user' | 'supervisor'): unknown;
  getSupervisorContext(sessionId: string): { cwd: string; projectCwd: string; agent: AgentType; rewinding: boolean; lastActivityAt: number; running?: boolean };
  getCompletedTurnChanges(sessionId: string): Promise<string[] | undefined>;
  addAutoTurnGate?(gate: (sessionId: string) => boolean): () => void;
  recheckAutoTurn?(sessionId: string): void;
}

interface CycleState {
  settings?: SessionSupervisorSettings;
  attempts: number;
  awaitingFix: boolean;
  lastFailure?: { command: string; normalizedTail: string };
  controller?: AbortController;
  watchdog?: ReturnType<typeof setTimeout>;
  generation: number;
  /** Verification work in flight, including the gaps before checks start and before the follow-up is sent. */
  busy: number;
}

function normalizeSettings(settings: Partial<SessionSupervisorSettings>): SessionSupervisorSettings {
  return {
    enabled: settings.enabled ?? DEFAULT_SETTINGS.enabled,
    maxRetries: Number.isInteger(settings.maxRetries) ? Math.min(10, Math.max(1, settings.maxRetries!)) : DEFAULT_SETTINGS.maxRetries,
    quotaThresholdPct: Number.isFinite(settings.quotaThresholdPct)
      ? Math.min(100, Math.max(0, settings.quotaThresholdPct as number))
      : DEFAULT_SETTINGS.quotaThresholdPct,
  };
}

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

export interface RunCheckDeps {
  /** Test seam for the process-tree kill; may return a promise that settles once the tree is gone. */
  kill?: (child: ChildProcess) => Promise<void> | void;
}

export const runVerificationCommand = (command: string, cwd: string, signal: AbortSignal, deps: RunCheckDeps = {}): ReturnType<CheckRunner> => new Promise((resolve) => {
  const started = Date.now();
  if (signal.aborted) {
    resolve({ exitCode: 130, durationMs: 0, outputTail: '' });
    return;
  }
  const shell = resolveShell();
  const child = spawn(shell.command, [...shell.args, command], {
    cwd,
    windowsHide: true,
    detached: process.platform !== 'win32',
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', PYTHON_COLORS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let settled = false;
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const appendText = (text: string) => {
    output = (output + text).slice(-OUTPUT_TAIL_LENGTH * 2);
  };
  child.stdout.on('data', (chunk: Buffer) => appendText(decoders.stdout.write(chunk)));
  child.stderr.on('data', (chunk: Buffer) => appendText(decoders.stderr.write(chunk)));
  const finish = (exitCode: number) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    resolve({ exitCode, durationMs: Date.now() - started, outputTail: stripAnsi(output).slice(-OUTPUT_TAIL_LENGTH) });
  };
  // Set once abort/timeout starts the kill: from then on only the kill outcome settles the check, so the child's
  // own close (which can precede taskkill's exit on Windows) never wins with its exit code.
  let killExitCode: number | undefined;
  const finishAfterKill = (exitCode: number) => {
    if (killExitCode !== undefined) return;
    killExitCode = exitCode;
    const killed = (deps.kill ?? killProcessTree)(child);
    if (killed) void killed.then(() => finish(exitCode));
    else finish(exitCode);
  };
  const abort = () => finishAfterKill(130);
  const timeout = setTimeout(() => finishAfterKill(124), CHECK_TIMEOUT_MS);
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', (err) => {
    appendText(err.message);
    if (killExitCode === undefined) finish(1);
  });
  child.on('close', (code) => {
    appendText(decoders.stdout.end() + decoders.stderr.end());
    if (killExitCode === undefined) finish(code ?? 1);
  });
});

export class SupervisorConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupervisorConflictError';
  }
}

export interface SupervisorOptions {
  manager: SupervisorManager;
  verifyStore: VerifyStore;
  quotaService: Pick<QuotaService, 'getQuota'>;
  runCheck?: CheckRunner;
  notify?: (ctx: SessionEventContext, preview: string) => void;
  watchdogMs?: number;
}

export class Supervisor {
  private readonly states = new Map<string, CycleState>();
  private readonly runCheck: CheckRunner;
  private readonly watchdogMs: number;
  private readonly removeHook: () => void;
  private readonly removeSessionHook?: () => void;
  private readonly removeGate?: () => void;

  constructor(private readonly options: SupervisorOptions) {
    this.runCheck = options.runCheck ?? runVerificationCommand;
    this.watchdogMs = options.watchdogMs ?? WATCHDOG_MS;
    this.removeHook = options.manager.addEventHook((ctx, event) => this.onEvent(ctx, event));
    this.removeSessionHook = options.manager.addSessionRemovedHook?.((sessionId) => this.forget(sessionId));
    // An automatic side report turn would abort the cycle: hold it until the cycle ends.
    this.removeGate = options.manager.addAutoTurnGate?.((sessionId) => {
      return this.isBusy(sessionId);
    });
  }

  /** A verification cycle is in progress: checks are running or a fix turn is expected. */
  isBusy(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state && (state.busy > 0 || state.awaitingFix));
  }

  private state(sessionId: string): CycleState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { attempts: 0, awaitingFix: false, generation: 0, busy: 0 };
      this.states.set(sessionId, state);
    }
    return state;
  }

  async getSettings(sessionId: string, cwd: string): Promise<SessionSupervisorSettings> {
    const state = this.state(sessionId);
    if (!state.settings) {
      const project = await this.options.verifyStore.get(cwd);
      state.settings = { ...DEFAULT_SETTINGS, enabled: project.defaultEnabled };
    }
    return { ...state.settings };
  }

  async setSettings(sessionId: string, cwd: string, settings: Partial<SessionSupervisorSettings>): Promise<SessionSupervisorSettings> {
    const state = this.state(sessionId);
    const current = await this.getSettings(sessionId, cwd);
    state.settings = normalizeSettings({ ...current, ...settings });
    if (!state.settings.enabled) this.reset(sessionId);
    return { ...state.settings };
  }

  dispose(): void {
    this.removeHook();
    this.removeSessionHook?.();
    this.removeGate?.();
    for (const id of [...this.states.keys()]) this.forget(id);
  }

  private forget(sessionId: string): void {
    this.reset(sessionId);
    this.states.delete(sessionId);
  }

  cancel(sessionId: string): void {
    this.reset(sessionId);
  }

  private contextFor(sessionId: string): SessionEventContext {
    const info = this.options.manager.getSupervisorContext(sessionId);
    return { sessionId, agent: info.agent, cwd: info.cwd, lastAssistantText: '', rewinding: info.rewinding };
  }

  private async track(sessionId: string, state: CycleState, task: () => Promise<void>): Promise<void> {
    state.busy++;
    try {
      await task();
    } finally {
      state.busy--;
      this.options.manager.recheckAutoTurn?.(sessionId);
    }
  }

  /** Starts a fresh cycle (attempt 0) now. Throws SupervisorConflictError when it cannot run. */
  async runNow(sessionId: string): Promise<void> {
    const info = this.options.manager.getSupervisorContext(sessionId);
    const state = this.state(sessionId);
    if (info.rewinding || info.running) throw new SupervisorConflictError('A turn is in progress');
    if (state.controller) throw new SupervisorConflictError('Checks are already running');
    const settings = await this.getSettings(sessionId, info.projectCwd);
    let checks: ProjectVerifySettings['checks'] = [];
    try {
      checks = (await this.options.verifyStore.get(info.projectCwd)).checks.filter((check) => check.enabled && check.command.trim());
    } catch {
      checks = [];
    }
    if (!checks.length) throw new SupervisorConflictError('No enabled checks configured');
    if (state.controller) throw new SupervisorConflictError('Checks are already running');
    // A turn or rewind may have started while the awaits above were pending.
    const fresh = this.options.manager.getSupervisorContext(sessionId);
    if (fresh.rewinding || fresh.running) throw new SupervisorConflictError('A turn is in progress');
    this.reset(sessionId);
    const generation = state.generation;
    void this.track(sessionId, state, () => this.runChecks(this.contextFor(sessionId), state, settings, checks, generation));
  }

  /** Cancels pending/running checks only (the CLI turn is untouched). Returns false when there was nothing to cancel. */
  cancelChecks(sessionId: string): boolean {
    const state = this.state(sessionId);
    if (!state.controller && !state.awaitingFix) return false;
    this.giveUp(this.contextFor(sessionId), state, 'interrupted', []);
    return true;
  }

  private reset(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    state.generation++;
    state.controller?.abort();
    state.controller = undefined;
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = undefined;
    state.attempts = 0;
    state.awaitingFix = false;
    state.lastFailure = undefined;
    this.options.manager.recheckAutoTurn?.(sessionId);
  }

  private onEvent(ctx: SessionEventContext, event: StreamEventPayload): void {
    const state = this.state(ctx.sessionId);
    if (event.type === 'user_message') {
      if (event.source !== 'supervisor') {
        this.interruptRunning(ctx, state);
        this.reset(ctx.sessionId);
      }
      return;
    }
    // A rewind truncates the cards itself, so no gave_up is emitted for it.
    if (event.type === 'rewound' || ctx.rewinding) {
      this.reset(ctx.sessionId);
      return;
    }
    if (event.type === 'turn_interrupted') {
      if (state.awaitingFix) this.giveUp(ctx, state, 'interrupted', []);
      else if (state.controller) {
        this.interruptRunning(ctx, state);
        this.reset(ctx.sessionId);
      }
      return;
    }
    if (event.type === 'turn_complete') {
      // Capture and clear the fix-turn state now: no watchdog while checks run.
      const fixTurn = state.awaitingFix;
      state.awaitingFix = false;
      if (state.watchdog) clearTimeout(state.watchdog);
      state.watchdog = undefined;
      void this.track(ctx.sessionId, state, () => this.handleTurn(ctx, state, fixTurn));
      return;
    }
    if (state.awaitingFix && event.type !== 'verification') this.armWatchdog(ctx, state);
  }

  /** Resolves a card left in `running` when checks are aborted by something other than cancelChecks. */
  private interruptRunning(ctx: SessionEventContext, state: CycleState): void {
    if (!state.controller || state.controller.signal.aborted) return;
    const maxRetries = state.settings?.maxRetries ?? DEFAULT_SETTINGS.maxRetries;
    this.emit(ctx, 'gave_up', state.attempts, maxRetries, [], 'interrupted');
  }

  private armWatchdog(ctx: SessionEventContext, state: CycleState): void {
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = setTimeout(() => {
      if (!state.awaitingFix) return;
      this.giveUp(ctx, state, 'stall_no_activity', []);
    }, this.watchdogMs);
  }

  private emit(ctx: SessionEventContext, phase: Extract<StreamEventPayload, { type: 'verification' }>['phase'], attempt: number, maxRetries: number, results: VerificationResult[], reason?: string): void {
    this.options.manager.emitSessionEvent(ctx.sessionId, {
      type: 'verification', phase, attempt, maxRetries, results, ...(reason ? { reason } : {}),
    });
  }

  private giveUp(ctx: SessionEventContext, state: CycleState, reason: string, results: VerificationResult[]): void {
    const attempt = state.attempts;
    const maxRetries = state.settings?.maxRetries ?? DEFAULT_SETTINGS.maxRetries;
    this.emit(ctx, 'gave_up', attempt, maxRetries, results, reason);
    this.options.notify?.(ctx, `Verification stopped: ${reason}`);
    this.reset(ctx.sessionId);
  }

  private async handleTurn(ctx: SessionEventContext, state: CycleState, fixTurn: boolean): Promise<void> {
    const generation = state.generation;
    let settings: SessionSupervisorSettings;
    let projectPath = ctx.cwd;
    try {
      projectPath = this.options.manager.getSupervisorContext(ctx.sessionId).projectCwd;
      settings = await this.getSettings(ctx.sessionId, projectPath);
    } catch {
      return;
    }
    if (!settings.enabled || state.generation !== generation) return;
    let checks: ProjectVerifySettings['checks'];
    try {
      checks = (await this.options.verifyStore.get(projectPath)).checks.filter((check) => check.enabled && check.command.trim());
    } catch {
      checks = [];
    }
    if (!checks.length) {
      if (fixTurn) this.reset(ctx.sessionId);
      return;
    }

    if (ctx.rewinding) {
      this.reset(ctx.sessionId);
      return;
    }
    let filesChanged: string[] | undefined;
    try {
      filesChanged = await this.options.manager.getCompletedTurnChanges(ctx.sessionId);
    } catch {
      filesChanged = undefined;
    }
    if (state.generation !== generation) return;
    if (fixTurn && filesChanged !== undefined && filesChanged.length === 0) {
      this.giveUp(ctx, state, 'stall_no_file_changes', []);
      return;
    }
    if (!fixTurn && filesChanged !== undefined && filesChanged.length === 0) {
      this.emit(ctx, 'skipped', state.attempts, settings.maxRetries, []);
      return;
    }

    if (!fixTurn) state.attempts = 0;
    await this.runChecks(ctx, state, settings, checks, generation);
  }

  private async runChecks(
    ctx: SessionEventContext,
    state: CycleState,
    settings: SessionSupervisorSettings,
    checks: ProjectVerifySettings['checks'],
    generation: number,
  ): Promise<void> {
    // `attempt` counts follow-up retries already sent (0 on the initial verification).
    const attempt = state.attempts;
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    this.emit(ctx, 'running', attempt, settings.maxRetries, []);
    const results: VerificationResult[] = [];
    let failure: VerificationResult | undefined;
    for (const check of checks) {
      if (controller.signal.aborted || state.generation !== generation) return;
      const result = await this.runCheck(check.command, ctx.cwd, controller.signal);
      const record = { command: check.command, ...result };
      results.push(record);
      if (result.exitCode !== 0) {
        failure = record;
        break;
      }
    }
    if (controller.signal.aborted || state.generation !== generation) return;
    state.controller = undefined;
    if (!failure) {
      this.emit(ctx, 'passed', attempt, settings.maxRetries, results);
      if (attempt > 0) this.options.notify?.(ctx, 'Verification passed after retry');
      this.reset(ctx.sessionId);
      return;
    }

    this.emit(ctx, 'failed', attempt, settings.maxRetries, results);
    const normalizedTail = failure.outputTail.replace(/\s+/g, ' ').trim().toLowerCase();
    const repeated = state.lastFailure?.command === failure.command && state.lastFailure.normalizedTail === normalizedTail;
    state.lastFailure = { command: failure.command, normalizedTail };
    if (repeated) {
      this.giveUp(ctx, state, 'stall_repeated_failure', results);
      return;
    }
    if (attempt >= settings.maxRetries) {
      this.giveUp(ctx, state, 'max_retries', results);
      return;
    }
    if (ctx.agent === 'claude' || ctx.agent === 'agy') {
      try {
        const quotas = await this.options.quotaService.getQuota();
        const remaining = quotas[ctx.agent].fiveHourRemaining;
        if (remaining !== null && remaining < settings.quotaThresholdPct) {
          this.giveUp(ctx, state, `quota_${remaining}_below_${settings.quotaThresholdPct}`, results);
          return;
        }
      } catch {
        // A missing quota signal is not a reason to block a retry.
      }
    }
    if (state.generation !== generation) return;
    const retry = attempt + 1;
    state.attempts = retry;
    state.awaitingFix = true;
    this.armWatchdog(ctx, state);
    const followup = `Verification failed (attempt ${retry}/${settings.maxRetries}):\n$ ${failure.command} (exit ${failure.exitCode})\n${failure.outputTail}\nFix the errors and keep the change minimal.`;
    try {
      this.options.manager.enqueueMessage(ctx.sessionId, followup, undefined, 'supervisor');
    } catch {
      this.giveUp(ctx, state, 'follow_up_failed', results);
    }
  }
}
