import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  AgentType,
  CreateScheduleRequest,
  ScheduleAction,
  ScheduleJob,
  ScheduleJobStatus,
  ScheduleQuotaStatus,
  ScheduleRun,
  ScheduleStreamEvent,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import type { NotificationStore } from '../notifications.js';
import type { QuotaService } from '../quota.js';
import type { SessionManager } from '../sessions/sessionManager.js';
import { getNextCronDate } from './cron.js';
import {
  computeNextQuotaPollMs,
  evaluateQuotaReady,
  type QuotaEvaluation,
} from './quotaReset.js';
import {
  defaultSchedulesPath,
  emptyScheduleState,
  MAX_RUNS_PER_JOB,
  MAX_SHELL_OUTPUT_BYTES,
  ScheduleStore,
  truncateShellOutput,
  type PersistedScheduleState,
} from './store.js';
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_TIMEOUT_MS,
  MIN_SHELL_TIMEOUT_MS,
  validateAction,
  validateCreateScheduleRequest,
  validateTrigger,
  validateUpdateScheduleRequest,
} from './validation.js';

/** Node.js setTimeout overflows above 2^31 - 1 ms (~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_CONCURRENT_SHELL = 4;
const SHELL_KILL_GRACE_MS = 2_000;
const TRUNCATION_PREFIX = '... [output truncated]\n';

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`Schedule "${id}" not found`);
    this.name = 'ScheduleNotFoundError';
  }
}

export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleValidationError';
  }
}

export class ScheduleBusyError extends Error {
  constructor(id: string) {
    super(`Schedule "${id}" is already running`);
    this.name = 'ScheduleBusyError';
  }
}

export interface ShellRunResult {
  exitCode: number;
  output: string;
}

export type ShellRunner = (
  cwd: string,
  command: string,
  timeoutMs: number,
) => Promise<ShellRunResult>;

export interface SchedulerDeps {
  storePath?: string;
  now?: () => number;
  quotaService?: Pick<QuotaService, 'getQuota'>;
  sessionManager?: Pick<SessionManager, 'createSession' | 'sendMessage' | 'queueOrSend'> &
    Partial<Pick<SessionManager, 'getSessionCwd'>>;
  notificationStore?: Pick<NotificationStore, 'push'>;
  shellRunner?: ShellRunner;
  validateCwd?: (cwd: string) => Promise<string>;
  maxConcurrentShell?: number;
}

type ScheduleListener = (ev: ScheduleStreamEvent) => void;

interface ActiveShellHandle {
  terminate: () => void;
}

class RollingTailBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;
    if (buf.length >= this.maxBytes) {
      this.truncated = true;
      this.chunks = [Buffer.from(buf.subarray(buf.length - this.maxBytes))];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      this.truncated = true;
      const excess = this.totalBytes - this.maxBytes;
      const first = this.chunks[0];
      if (first.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= first.length;
      } else {
        this.chunks[0] = Buffer.from(first.subarray(excess));
        this.totalBytes -= excess;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    const merged =
      this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalBytes);
    if (!this.truncated) {
      return merged.toString('utf8');
    }
    const prefixBuf = Buffer.from(TRUNCATION_PREFIX, 'utf8');
    const keepBytes = Math.max(0, this.maxBytes - prefixBuf.length);
    let start = Math.max(0, merged.length - keepBytes);
    while (start < merged.length && (merged[start] & 0xc0) === 0x80) {
      start++;
    }
    return TRUNCATION_PREFIX + merged.subarray(start).toString('utf8');
  }
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited.
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process may already have exited.
    }
  }
}

function clampTimeoutMs(timeoutMs?: number): number {
  const raw = timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  return Math.max(MIN_SHELL_TIMEOUT_MS, Math.min(MAX_SHELL_TIMEOUT_MS, Math.round(raw)));
}

function spawnShellWithTracking(
  cwd: string,
  command: string,
  timeoutMs: number,
  onHandle?: (handle: ActiveShellHandle) => () => void,
): Promise<ShellRunResult> {
  const isWin = process.platform === 'win32';
  const binary = isWin ? 'cmd.exe' : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
  const outputBuffer = new RollingTailBuffer(MAX_SHELL_OUTPUT_BYTES);

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let terminatedByStop = false;
    let terminating = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let child: ChildProcess;

    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    let unregister: (() => void) | undefined;
    const settle = (result: ShellRunResult) => {
      if (settled) return;
      settled = true;
      clearTimers();
      unregister?.();
      resolve(result);
    };

    const initiateKill = (reason: 'timeout' | 'stop') => {
      if (reason === 'timeout') timedOut = true;
      else terminatedByStop = true;
      if (terminating) return;
      terminating = true;
      killProcessTree(child, 'SIGTERM');
      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        killProcessTree(child, 'SIGKILL');
      }, SHELL_KILL_GRACE_MS);
      forceKillTimer.unref?.();
    };

    try {
      child = spawn(binary, args, {
        cwd,
        detached: !isWin,
        windowsHide: isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
      });
    } catch (err) {
      settle({
        exitCode: 1,
        output: truncateShellOutput((err as Error).message || 'Failed to spawn shell command'),
      });
      return;
    }

    unregister = onHandle?.({
      terminate: () => initiateKill('stop'),
    });

    child.stdout?.on('data', (chunk: Buffer) => outputBuffer.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => outputBuffer.append(chunk));

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      initiateKill('timeout');
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.once('error', (err) => {
      const existing = outputBuffer.toString();
      const msg = err.message || 'Command failed';
      settle({
        exitCode: 1,
        output: truncateShellOutput(existing ? `${existing}\n${msg}` : msg),
      });
    });

    child.once('close', (code, signal) => {
      const collected = outputBuffer.toString();
      if (timedOut) {
        const msg = `Command timed out after ${timeoutMs}ms`;
        settle({
          exitCode: 124,
          output: truncateShellOutput(collected ? `${collected}\n${msg}` : msg),
        });
        return;
      }
      if (terminatedByStop) {
        const msg = 'Command cancelled by daemon shutdown';
        settle({
          exitCode: 1,
          output: truncateShellOutput(collected ? `${collected}\n${msg}` : msg),
        });
        return;
      }
      if (code === 0) {
        settle({ exitCode: 0, output: truncateShellOutput(collected) });
        return;
      }
      if (typeof code === 'number') {
        settle({
          exitCode: code,
          output: truncateShellOutput(collected || `Command exited with code ${code}`),
        });
        return;
      }
      const msg = signal ? `Command terminated by signal ${signal}` : 'Command failed';
      settle({
        exitCode: 1,
        output: truncateShellOutput(collected ? `${collected}\n${msg}` : msg),
      });
    });
  });
}

export function defaultShellRunner(
  cwd: string,
  command: string,
  timeoutMs: number,
): Promise<ShellRunResult> {
  return spawnShellWithTracking(cwd, command, timeoutMs);
}

function cloneJob(job: ScheduleJob): ScheduleJob {
  return {
    ...job,
    trigger: { ...job.trigger },
    action: { ...job.action },
    ...(job.quotaStatus ? { quotaStatus: { ...job.quotaStatus } } : {}),
  };
}

function cloneRun(run: ScheduleRun): ScheduleRun {
  return { ...run };
}

function isRecurringTrigger(trigger: ScheduleTrigger): boolean {
  return trigger.kind === 'interval' || trigger.kind === 'cron';
}

export class SchedulerService {
  private readonly store: ScheduleStore;
  private readonly now: () => number;
  private readonly quotaService?: SchedulerDeps['quotaService'];
  private readonly sessionManager?: SchedulerDeps['sessionManager'];
  private readonly notificationStore?: SchedulerDeps['notificationStore'];
  private readonly shellRunner: ShellRunner;
  private readonly validateCwd?: (cwd: string) => Promise<string>;
  private readonly maxConcurrentShell: number;

  private state: PersistedScheduleState = emptyScheduleState();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private quotaPollTimer: NodeJS.Timeout | null = null;
  private readonly activeJobs = new Set<string>();
  private readonly activePromises = new Set<Promise<void>>();
  private readonly activeShellHandles = new Set<ActiveShellHandle>();
  private readonly listeners = new Set<ScheduleListener>();
  private activeShellCount = 0;
  private readonly shellQueue: Array<(acquired: boolean) => void> = [];
  private started = false;
  private quotaPollInFlight = false;
  private pendingQuotaRepoll = false;

  constructor(deps: SchedulerDeps = {}) {
    this.store = new ScheduleStore(deps.storePath ?? defaultSchedulesPath());
    this.now = deps.now ?? (() => Date.now());
    this.quotaService = deps.quotaService;
    this.sessionManager = deps.sessionManager;
    this.notificationStore = deps.notificationStore;
    this.shellRunner = deps.shellRunner ?? defaultShellRunner;
    this.validateCwd = deps.validateCwd;
    this.maxConcurrentShell = Math.max(
      1,
      Math.floor(deps.maxConcurrentShell ?? DEFAULT_MAX_CONCURRENT_SHELL),
    );
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.state = this.store.load();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;

    // 1. Mark any stale running runs as failed (daemon restart interruption).
    for (const runs of Object.values(this.state.runs)) {
      for (const run of runs) {
        if (run.status === 'running') {
          run.status = 'failed';
          run.completedAt = nowIso;
          run.error = 'Interrupted by daemon restart';
          changed = true;
        }
      }
    }

    const toRunNow: Array<{ jobId: string; reason: string }> = [];

    // 2. Recover job states and evaluate missed runs.
    for (const job of this.state.jobs) {
      try {
        const triggerCheck = validateTrigger(job.trigger);
        if (!triggerCheck.ok) {
          throw new Error(`Invalid persisted trigger: ${triggerCheck.error}`);
        }
        const actionCheck = validateAction(job.action);
        if (!actionCheck.ok) {
          throw new Error(`Invalid persisted action: ${actionCheck.error}`);
        }

        if (job.status === 'running') {
          if (isRecurringTrigger(job.trigger)) {
            job.status = 'scheduled';
            job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
            job.lastError = 'Interrupted by daemon restart';
          } else {
            job.status = 'failed';
            job.nextRunAt = undefined;
            job.lastError = 'Interrupted by daemon restart';
          }
          job.updatedAt = nowIso;
          changed = true;
          continue;
        }

        if (job.status === 'scheduled' && job.trigger.kind !== 'quota_ready') {
          if (!job.nextRunAt) {
            job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
            job.updatedAt = nowIso;
            changed = true;
            if (job.trigger.kind !== 'at') {
              continue;
            }
          }
          const dueMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
          if (!Number.isFinite(dueMs)) {
            job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
            job.updatedAt = nowIso;
            changed = true;
            continue;
          }
          if (dueMs <= nowMs) {
            if (job.missedPolicy === 'run_now') {
              if (isRecurringTrigger(job.trigger)) {
                job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
                job.updatedAt = nowIso;
                changed = true;
              } else {
                job.nextRunAt = undefined;
              }
              toRunNow.push({ jobId: job.id, reason: 'missed_run' });
            } else {
              // missedPolicy === 'skip'
              if (job.trigger.kind === 'at') {
                job.status = 'completed';
                job.nextRunAt = undefined;
              } else {
                job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
              }
              job.updatedAt = nowIso;
              changed = true;
            }
          }
        }
      } catch (err) {
        job.status = 'failed';
        job.nextRunAt = undefined;
        job.lastError = (err as Error).message || 'Corrupted schedule entry';
        job.updatedAt = nowIso;
        changed = true;
        console.warn(`[scheduler] Marking corrupted job "${job.id}" as failed:`, job.lastError);
      }
    }

    if (changed) {
      this.persist();
    }

    // 3. Arm timers for scheduled jobs and quota polling (only if waiting_quota jobs exist).
    for (const job of this.state.jobs) {
      if (job.status === 'scheduled') {
        try {
          this.armJobTimer(job);
        } catch (err) {
          job.status = 'failed';
          job.nextRunAt = undefined;
          job.lastError = (err as Error).message || 'Failed to arm schedule timer';
          job.updatedAt = nowIso;
          this.persist();
        }
      }
    }
    this.ensureQuotaPollScheduled(true);

    // 4. Fire missed runs asynchronously.
    for (const entry of toRunNow) {
      this.launchRun(entry.jobId, entry.reason, true);
    }
  }

  stop(): void {
    this.started = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.quotaPollTimer) {
      clearTimeout(this.quotaPollTimer);
      this.quotaPollTimer = null;
    }
    for (const handle of this.activeShellHandles) {
      handle.terminate();
    }
    const queued = this.shellQueue.splice(0, this.shellQueue.length);
    for (const waiter of queued) {
      waiter(false);
    }
  }

  /** Resolves once all currently active run executions have settled (useful in tests). */
  async waitForIdle(): Promise<void> {
    while (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises]);
    }
  }

  listJobs(): ScheduleJob[] {
    return this.state.jobs.map(cloneJob);
  }

  getJob(id: string): ScheduleJob | null {
    const job = this.findJob(id);
    return job ? cloneJob(job) : null;
  }

  getRuns(id: string): ScheduleRun[] {
    if (!this.findJob(id)) {
      throw new ScheduleNotFoundError(id);
    }
    return (this.state.runs[id] ?? []).map(cloneRun);
  }

  subscribe(listener: ScheduleListener): () => void {
    listener({ type: 'snapshot', jobs: this.listJobs() });
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async createJob(rawReq: CreateScheduleRequest): Promise<ScheduleJob> {
    const validated = validateCreateScheduleRequest(rawReq);
    if (!validated.ok) {
      throw new ScheduleValidationError(validated.error);
    }
    const req = validated.value;
    const nowMs = this.now();

    if (req.trigger.kind === 'at' && Date.parse(req.trigger.runAt) <= nowMs) {
      throw new ScheduleValidationError('trigger.runAt must be in the future');
    }

    const action = await this.normalizeActionCwd(req.action);
    const nowIso = new Date(nowMs).toISOString();
    const isQuota = req.trigger.kind === 'quota_ready';
    const nextRunAt = isQuota ? undefined : this.computeNextRunAt(req.trigger, nowMs);

    const job: ScheduleJob = {
      id: crypto.randomUUID(),
      name: req.name,
      trigger: req.trigger,
      action,
      missedPolicy: req.missedPolicy ?? 'skip',
      status: isQuota ? 'waiting_quota' : 'scheduled',
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(nextRunAt ? { nextRunAt } : {}),
      runCount: 0,
    };

    this.state.jobs.unshift(job);
    this.state.runs[job.id] = [];
    this.persist();
    this.broadcast({ type: 'job_updated', job: cloneJob(job) });

    if (this.started) {
      if (isQuota) {
        this.ensureQuotaPollScheduled(true);
      } else {
        this.armJobTimer(job);
      }
    }

    return cloneJob(job);
  }

  async updateJob(id: string, rawReq: UpdateScheduleRequest): Promise<ScheduleJob> {
    if (!this.findJob(id)) throw new ScheduleNotFoundError(id);

    const validated = validateUpdateScheduleRequest(rawReq);
    if (!validated.ok) {
      throw new ScheduleValidationError(validated.error);
    }
    const req = validated.value;
    const nowMs = this.now();

    if (req.trigger !== undefined && this.activeJobs.has(id)) {
      throw new ScheduleBusyError(id);
    }

    if (req.trigger?.kind === 'at' && Date.parse(req.trigger.runAt) <= nowMs) {
      throw new ScheduleValidationError('trigger.runAt must be in the future');
    }

    const normalizedAction =
      req.action !== undefined ? await this.normalizeActionCwd(req.action) : undefined;

    // Re-lookup after awaiting normalizeActionCwd in case the job was deleted or started concurrently.
    const job = this.findJob(id);
    if (!job) throw new ScheduleNotFoundError(id);
    if (req.trigger !== undefined && this.activeJobs.has(id)) {
      throw new ScheduleBusyError(id);
    }

    if (normalizedAction !== undefined) {
      job.action = normalizedAction;
    }
    if (req.name !== undefined) {
      job.name = req.name;
    }
    if (req.missedPolicy !== undefined) {
      job.missedPolicy = req.missedPolicy;
    }

    let triggerChanged = false;
    if (req.trigger !== undefined) {
      job.trigger = req.trigger;
      triggerChanged = true;
      delete this.state.quotaWaitMeta[job.id];
      job.quotaStatus = undefined;
      if (job.status !== 'paused' && job.status !== 'cancelled' && job.status !== 'running') {
        if (req.trigger.kind === 'quota_ready') {
          job.status = 'waiting_quota';
          job.nextRunAt = undefined;
        } else {
          job.status = 'scheduled';
          job.nextRunAt = this.computeNextRunAt(req.trigger, nowMs);
        }
      } else if (job.status === 'paused' || job.status === 'cancelled') {
        job.nextRunAt = undefined;
      }
    }

    job.updatedAt = new Date(nowMs).toISOString();
    this.persist();
    this.broadcast({ type: 'job_updated', job: cloneJob(job) });

    if (this.started && triggerChanged) {
      this.clearJobTimer(job.id);
      if (job.status === 'scheduled') {
        this.armJobTimer(job);
      }
      this.ensureQuotaPollScheduled(job.status === 'waiting_quota');
    }

    return cloneJob(job);
  }

  deleteJob(id: string): void {
    const idx = this.state.jobs.findIndex((j) => j.id === id);
    if (idx === -1) throw new ScheduleNotFoundError(id);

    this.clearJobTimer(id);
    this.state.jobs.splice(idx, 1);
    delete this.state.runs[id];
    delete this.state.quotaWaitMeta[id];
    this.persist();
    this.broadcast({ type: 'job_deleted', id });

    if (this.started) {
      this.ensureQuotaPollScheduled(false);
    }
  }

  pauseJob(id: string): ScheduleJob {
    const job = this.findJob(id);
    if (!job) throw new ScheduleNotFoundError(id);

    this.clearJobTimer(id);
    delete this.state.quotaWaitMeta[id];
    if (job.quotaStatus) {
      job.quotaStatus = { ...job.quotaStatus, nextCheckAt: undefined };
    }
    job.status = 'paused';
    job.nextRunAt = undefined;
    job.updatedAt = new Date(this.now()).toISOString();
    this.persist();
    this.broadcast({ type: 'job_updated', job: cloneJob(job) });

    if (this.started) {
      this.ensureQuotaPollScheduled(false);
    }

    return cloneJob(job);
  }

  resumeJob(id: string): ScheduleJob {
    const job = this.findJob(id);
    if (!job) throw new ScheduleNotFoundError(id);
    if (this.activeJobs.has(id)) {
      throw new ScheduleBusyError(id);
    }

    const nowMs = this.now();
    if (job.trigger.kind === 'at' && Date.parse(job.trigger.runAt) <= nowMs) {
      throw new ScheduleValidationError(
        'Cannot resume an "at" schedule whose time has passed; update trigger.runAt or run manually',
      );
    }

    delete this.state.quotaWaitMeta[id];
    if (job.trigger.kind === 'quota_ready') {
      job.status = 'waiting_quota';
      job.nextRunAt = undefined;
    } else {
      job.status = 'scheduled';
      job.nextRunAt = this.computeNextRunAt(job.trigger, nowMs);
    }
    job.lastError = undefined;
    job.updatedAt = new Date(nowMs).toISOString();
    this.persist();
    this.broadcast({ type: 'job_updated', job: cloneJob(job) });

    if (this.started) {
      if (job.status === 'waiting_quota') {
        this.ensureQuotaPollScheduled(true);
      } else {
        this.armJobTimer(job);
      }
    }

    return cloneJob(job);
  }

  runNow(id: string): ScheduleRun {
    const job = this.findJob(id);
    if (!job) throw new ScheduleNotFoundError(id);
    if (this.activeJobs.has(id)) {
      throw new ScheduleBusyError(id);
    }
    const run = this.launchRun(id, 'manual', false);
    if (!run) {
      throw new ScheduleBusyError(id);
    }
    return cloneRun(run);
  }

  /**
   * Checks all active `waiting_quota` jobs against the latest quota snapshot.
   * Exposed publicly so tests can drive polling deterministically without real timers.
   */
  async pollQuotaNow(): Promise<void> {
    if (this.quotaPollInFlight) {
      this.pendingQuotaRepoll = true;
      return;
    }

    const waiting = this.state.jobs.filter(
      (j) => j.status === 'waiting_quota' && j.trigger.kind === 'quota_ready' && !this.activeJobs.has(j.id),
    );
    if (waiting.length === 0) {
      this.clearQuotaPollTimer();
      return;
    }

    if (!this.quotaService) {
      return;
    }

    this.quotaPollInFlight = true;
    this.clearQuotaPollTimer();
    try {
      const quota = await this.quotaService.getQuota(true);
      const nowMs = this.now();
      let minDelayMs = Infinity;
      let stateChanged = false;
      const toFire: string[] = [];

      for (const job of waiting) {
        // Re-check in case the job was paused/deleted while getQuota() was awaiting.
        if (job.status !== 'waiting_quota' || job.trigger.kind !== 'quota_ready' || this.activeJobs.has(job.id)) {
          continue;
        }
        const evaluation = evaluateQuotaReady(quota, job.trigger, nowMs);
        const decision = this.evaluateQuotaWaitPolicy(job, job.trigger, evaluation, nowMs);

        if (decision.shouldFire) {
          job.quotaStatus = {
            ...(evaluation.remainingFiveHourPct !== undefined
              ? { remainingFiveHourPct: evaluation.remainingFiveHourPct }
              : {}),
            ...(evaluation.remainingWeeklyPct !== undefined
              ? { remainingWeeklyPct: evaluation.remainingWeeklyPct }
              : {}),
            ...(evaluation.resetsAt ? { resetsAt: evaluation.resetsAt } : {}),
            note: 'Quota ready — starting run',
          };
          job.updatedAt = new Date(nowMs).toISOString();
          stateChanged = true;
          this.broadcast({ type: 'job_updated', job: cloneJob(job) });
          toFire.push(job.id);
        } else {
          const delayMs = computeNextQuotaPollMs(evaluation, nowMs, decision.targetResetMs);
          minDelayMs = Math.min(minDelayMs, delayMs);
          const nextStatus: ScheduleQuotaStatus = {
            ...(evaluation.remainingFiveHourPct !== undefined
              ? { remainingFiveHourPct: evaluation.remainingFiveHourPct }
              : {}),
            ...(evaluation.remainingWeeklyPct !== undefined
              ? { remainingWeeklyPct: evaluation.remainingWeeklyPct }
              : {}),
            ...(decision.targetResetMs !== undefined
              ? { resetsAt: new Date(decision.targetResetMs).toISOString() }
              : evaluation.resetsAt
                ? { resetsAt: evaluation.resetsAt }
                : {}),
            nextCheckAt: new Date(nowMs + delayMs).toISOString(),
            note: decision.note,
          };
          job.quotaStatus = nextStatus;
          job.updatedAt = new Date(nowMs).toISOString();
          stateChanged = true;
          this.broadcast({ type: 'job_updated', job: cloneJob(job) });
        }
      }

      if (stateChanged) {
        this.persist();
      }

      for (const jobId of toFire) {
        this.launchRun(jobId, 'quota_ready', true);
      }

      if (this.started && Number.isFinite(minDelayMs)) {
        this.scheduleQuotaPollIn(minDelayMs);
      }
    } catch (err) {
      console.warn('[scheduler] Quota poll failed:', (err as Error).message);
      if (this.started && this.hasWaitingQuotaJobs()) {
        this.scheduleQuotaPollIn(5 * 60_000);
      }
    } finally {
      this.quotaPollInFlight = false;
      if (this.pendingQuotaRepoll && this.started) {
        this.pendingQuotaRepoll = false;
        this.ensureQuotaPollScheduled(true);
      }
    }
  }

  private evaluateQuotaWaitPolicy(
    job: ScheduleJob,
    trigger: Extract<ScheduleTrigger, { kind: 'quota_ready' }>,
    evaluation: QuotaEvaluation,
    nowMs: number,
  ): { shouldFire: boolean; note: string; targetResetMs?: number } {
    if (!trigger.waitForReset) {
      return {
        shouldFire: evaluation.ready,
        note: evaluation.note,
        targetResetMs: evaluation.resetsAtMs,
      };
    }

    const meta = (this.state.quotaWaitMeta[job.id] ??= {});

    if (evaluation.unavailable) {
      return {
        shouldFire: false,
        note: evaluation.note,
      };
    }

    if (!evaluation.ready) {
      meta.sawDepleted = true;
      if (evaluation.resetsAtMs !== undefined) {
        meta.waitForResetTargetMs = evaluation.resetsAtMs;
      }
      return {
        shouldFire: false,
        note: `${evaluation.note} (waiting for reset)`,
        targetResetMs: evaluation.resetsAtMs ?? meta.waitForResetTargetMs,
      };
    }

    // Quota is currently at/above threshold.
    if (meta.sawDepleted) {
      return { shouldFire: true, note: 'Quota reset recovered' };
    }
    if (meta.waitForResetTargetMs !== undefined && nowMs >= meta.waitForResetTargetMs) {
      return { shouldFire: true, note: 'Quota reset window elapsed' };
    }
    if (
      meta.waitForResetTargetMs === undefined &&
      evaluation.resetsAtMs !== undefined &&
      evaluation.resetsAtMs > nowMs
    ) {
      meta.waitForResetTargetMs = evaluation.resetsAtMs;
      return {
        shouldFire: false,
        note: 'Waiting for next quota reset window',
        targetResetMs: meta.waitForResetTargetMs,
      };
    }
    if (meta.waitForResetTargetMs !== undefined) {
      return {
        shouldFire: false,
        note: 'Waiting for next quota reset window',
        targetResetMs: meta.waitForResetTargetMs,
      };
    }
    return {
      shouldFire: false,
      note: 'Waiting for reset window (no reset timestamp reported; waiting for quota drop and recovery)',
    };
  }

  private async normalizeActionCwd(action: ScheduleAction): Promise<ScheduleAction> {
    if (!this.validateCwd || (action.kind !== 'new_session' && action.kind !== 'shell')) {
      return action;
    }
    const validCwd = await this.validateCwd(action.cwd);
    return { ...action, cwd: validCwd };
  }

  private computeNextRunAt(trigger: ScheduleTrigger, fromMs: number): string | undefined {
    if (trigger.kind === 'at') {
      return trigger.runAt;
    }
    if (trigger.kind === 'interval') {
      return new Date(fromMs + trigger.everyMs).toISOString();
    }
    if (trigger.kind === 'cron') {
      return getNextCronDate(trigger.expression, new Date(fromMs), trigger.timezone).toISOString();
    }
    return undefined;
  }

  private armJobTimer(job: ScheduleJob): void {
    this.clearJobTimer(job.id);
    if (!this.started || job.status !== 'scheduled' || !job.nextRunAt) return;

    const targetMs = Date.parse(job.nextRunAt);
    if (!Number.isFinite(targetMs)) return;

    const delay = Math.max(0, targetMs - this.now());
    const chunk = Math.min(delay, MAX_TIMEOUT_MS);

    const timer = setTimeout(() => {
      this.timers.delete(job.id);
      if (!this.started) return;
      const current = this.findJob(job.id);
      if (!current || current.status !== 'scheduled' || !current.nextRunAt) return;
      const currentTarget = Date.parse(current.nextRunAt);
      if (this.now() < currentTarget - 25) {
        // Re-arm for remaining time (either >24.8d overflow chunk or clock adjustment).
        this.armJobTimer(current);
        return;
      }
      if (isRecurringTrigger(current.trigger)) {
        // Advance schedule immediately so a long run never blocks future timing calculation.
        // Anchor to max(now, currentTarget) so firing within the 25ms early tolerance never double-fires.
        current.nextRunAt = this.computeNextRunAt(current.trigger, Math.max(this.now(), currentTarget));
        this.persist();
      } else {
        current.nextRunAt = undefined;
      }
      this.launchRun(current.id, current.trigger.kind, true);
    }, chunk);
    timer.unref?.();
    this.timers.set(job.id, timer);
  }

  private clearJobTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  private hasWaitingQuotaJobs(): boolean {
    return this.state.jobs.some(
      (j) => j.status === 'waiting_quota' && j.trigger.kind === 'quota_ready',
    );
  }

  private clearQuotaPollTimer(): void {
    if (this.quotaPollTimer) {
      clearTimeout(this.quotaPollTimer);
      this.quotaPollTimer = null;
    }
  }

  private ensureQuotaPollScheduled(immediate: boolean): void {
    if (!this.hasWaitingQuotaJobs()) {
      this.clearQuotaPollTimer();
      return;
    }
    if (!this.started) return;
    if (immediate) {
      if (this.quotaPollInFlight) {
        this.pendingQuotaRepoll = true;
        return;
      }
      this.scheduleQuotaPollIn(0);
    } else if (!this.quotaPollTimer && !this.quotaPollInFlight) {
      this.scheduleQuotaPollIn(0);
    }
  }

  private scheduleQuotaPollIn(delayMs: number): void {
    this.clearQuotaPollTimer();
    const clamped = Math.max(0, Math.min(delayMs, MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.quotaPollTimer = null;
      if (!this.started) return;
      void this.pollQuotaNow();
    }, clamped);
    timer.unref?.();
    this.quotaPollTimer = timer;
  }

  private launchRun(
    jobId: string,
    triggerReason: string,
    triggeredBySchedule: boolean,
  ): ScheduleRun | null {
    const job = this.findJob(jobId);
    if (!job || this.activeJobs.has(jobId)) return null;

    this.activeJobs.add(jobId);
    const previousStatus: ScheduleJobStatus = job.status;
    const nowIso = new Date(this.now()).toISOString();

    const run: ScheduleRun = {
      id: crypto.randomUUID(),
      jobId: job.id,
      status: 'running',
      triggeredAt: nowIso,
      triggerReason,
    };

    job.status = 'running';
    job.lastRunAt = nowIso;
    job.lastRunId = run.id;
    job.runCount += 1;
    job.updatedAt = nowIso;

    const list = (this.state.runs[job.id] ??= []);
    list.unshift(run);
    if (list.length > MAX_RUNS_PER_JOB) {
      list.length = MAX_RUNS_PER_JOB;
    }

    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });
    this.broadcast({ type: 'job_updated', job: cloneJob(job) });
    this.emitNotification(job, run, 'schedule_started');

    const promise = this.executeRunBody(job, run, previousStatus, triggeredBySchedule).finally(() => {
      this.activeJobs.delete(jobId);
      this.activePromises.delete(promise);
    });
    this.activePromises.add(promise);
    return run;
  }

  private async executeRunBody(
    job: ScheduleJob,
    run: ScheduleRun,
    previousStatus: ScheduleJobStatus,
    triggeredBySchedule: boolean,
  ): Promise<void> {
    try {
      const action = job.action;
      if (action.kind === 'new_session') {
        if (!this.sessionManager) {
          throw new Error('SessionManager is unavailable');
        }
        const created = await this.sessionManager.createSession({
          agent: action.agent,
          cwd: action.cwd,
          permissionMode: action.permissionMode ?? 'auto',
          ...(action.model ? { model: action.model } : {}),
          ...(action.effort ? { effort: action.effort } : {}),
          ...(action.safeMode !== undefined ? { safeMode: action.safeMode } : {}),
          ...(action.worktree !== undefined ? { worktree: action.worktree } : {}),
          ...(action.browserTools !== undefined ? { browserTools: action.browserTools } : {}),
          ...(action.disableSkills !== undefined ? { disableSkills: action.disableSkills } : {}),
          ...(action.billingMode ? { billingMode: action.billingMode } : {}),
        });
        run.sessionId = created.sessionId;
        this.sessionManager.sendMessage(created.sessionId, action.prompt, undefined, 'scheduler');
        run.status = 'completed';
      } else if (action.kind === 'follow_up') {
        if (!this.sessionManager) {
          throw new Error('SessionManager is unavailable');
        }
        run.sessionId = action.sessionId;
        this.sessionManager.queueOrSend(action.sessionId, action.prompt, undefined, 'scheduler');
        run.status = 'completed';
      } else if (action.kind === 'shell') {
        if (!this.started) {
          throw new Error('Cancelled: scheduler stopped');
        }
        let acquired = false;
        if (this.activeShellCount < this.maxConcurrentShell) {
          this.activeShellCount++;
          acquired = true;
        } else {
          acquired = await this.acquireShellSlot();
        }
        if (!acquired || !this.started) {
          if (acquired) {
            this.releaseShellSlot();
          }
          throw new Error('Cancelled: scheduler stopped');
        }
        let result: ShellRunResult;
        try {
          const cwd = this.validateCwd ? await this.validateCwd(action.cwd) : action.cwd;
          if (!this.started) {
            throw new Error('Cancelled: scheduler stopped');
          }
          const timeoutMs = clampTimeoutMs(action.timeoutMs);
          result = await this.runShell(cwd, action.command, timeoutMs);
        } finally {
          this.releaseShellSlot();
        }
        run.exitCode = result.exitCode;
        run.output = truncateShellOutput(result.output);
        if (result.exitCode === 0) {
          run.status = 'completed';
        } else {
          run.status = 'failed';
          run.error = `Command exited with code ${result.exitCode}`;
        }
      }
    } catch (err) {
      run.status = 'failed';
      run.error = (err as Error).message || 'Scheduled action failed';
    }

    const doneMs = this.now();
    const doneIso = new Date(doneMs).toISOString();
    run.completedAt = doneIso;

    // Re-lookup in case job was deleted while executing.
    const current = this.findJob(job.id);
    if (!current) {
      this.persist();
      this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      this.emitNotification(job, run, run.status === 'failed' ? 'schedule_failed' : 'schedule_completed');
      return;
    }

    current.lastError = run.status === 'failed' ? run.error : undefined;
    current.updatedAt = doneIso;

    if (current.status === 'paused' || current.status === 'cancelled') {
      // Respect pause/cancel requested mid-run.
    } else if (!triggeredBySchedule) {
      current.status = previousStatus === 'running' ? 'completed' : previousStatus;
    } else if (isRecurringTrigger(current.trigger)) {
      current.status = 'scheduled';
      if (!current.nextRunAt || Date.parse(current.nextRunAt) <= doneMs) {
        current.nextRunAt = this.computeNextRunAt(current.trigger, doneMs);
      }
    } else {
      delete this.state.quotaWaitMeta[current.id];
      current.status = run.status === 'failed' ? 'failed' : 'completed';
      current.nextRunAt = undefined;
    }

    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });
    this.broadcast({ type: 'job_updated', job: cloneJob(current) });
    this.emitNotification(
      current,
      run,
      run.status === 'failed' ? 'schedule_failed' : 'schedule_completed',
    );

    if (this.started && current.status === 'scheduled') {
      this.armJobTimer(current);
    }
    if (this.started) {
      this.ensureQuotaPollScheduled(false);
    }
  }

  private emitNotification(
    job: ScheduleJob,
    run: ScheduleRun,
    kind: 'schedule_started' | 'schedule_completed' | 'schedule_failed',
  ): void {
    if (!this.notificationStore) return;
    // The prompt was only delivered: the chat reports its own completion when it is really finished.
    if (kind === 'schedule_completed' && job.action.kind !== 'shell') return;
    let agent: AgentType = 'native';
    let cwd = process.cwd();
    if (job.action.kind === 'new_session') {
      agent = job.action.agent;
      cwd = job.action.cwd;
    } else if (job.action.kind === 'shell') {
      cwd = job.action.cwd;
    } else if (job.action.kind === 'follow_up') {
      cwd = this.sessionManager?.getSessionCwd?.(job.action.sessionId) ?? cwd;
    }

    const preview =
      kind === 'schedule_started'
        ? `Schedule "${job.name}" started`
        : kind === 'schedule_completed'
          ? `Schedule "${job.name}" completed`
          : `Schedule "${job.name}" failed: ${run.error ?? 'Unknown error'}`;

    this.notificationStore.push({
      sessionId: run.sessionId ?? '',
      scheduleId: job.id,
      agent,
      cwd,
      preview,
      kind,
    });
  }

  private acquireShellSlot(): Promise<boolean> {
    if (!this.started) {
      return Promise.resolve(false);
    }
    if (this.activeShellCount < this.maxConcurrentShell) {
      this.activeShellCount++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.shellQueue.push((acquired) => {
        if (acquired) {
          this.activeShellCount++;
        }
        resolve(acquired);
      });
    });
  }

  private releaseShellSlot(): void {
    this.activeShellCount = Math.max(0, this.activeShellCount - 1);
    const next = this.shellQueue.shift();
    if (next) next(true);
  }

  private runShell(cwd: string, command: string, timeoutMs: number): Promise<ShellRunResult> {
    if (this.shellRunner === defaultShellRunner) {
      return spawnShellWithTracking(cwd, command, timeoutMs, (handle) => {
        this.activeShellHandles.add(handle);
        return () => {
          this.activeShellHandles.delete(handle);
        };
      });
    }
    return this.shellRunner(cwd, command, timeoutMs);
  }

  private findJob(id: string): ScheduleJob | undefined {
    return this.state.jobs.find((j) => j.id === id);
  }

  private persist(): void {
    this.store.save(this.state);
  }

  private broadcast(ev: ScheduleStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // Ignore broken socket listeners.
      }
    }
  }
}
