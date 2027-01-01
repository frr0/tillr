import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type {
  AgentType,
  CreateScheduleRequest,
  DecideExternalApprovalRequest,
  EffortLevel,
  ExternalGithubItem,
  HeldIssue,
  HeldIssueReason,
  HeldIssuesResponse,
  QuotaBucketId,
  QuotaPacedBucketConfig,
  QuotaPacedDecision,
  QuotaPacedTrigger,
  QuotaResponse,
  ReleaseHeldIssueRequest,
  ReleaseHeldIssueResponse,
  ScheduleAction,
  ScheduleJob,
  ScheduleJobStatus,
  ScheduleQuotaStatus,
  ScheduleSkippedIssue,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleStreamEvent,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import type { NotificationStore } from '../notifications.js';
import type { QuotaService } from '../quota.js';
import type { SessionManager } from '../sessions/sessionManager.js';
import {
  buildExternalGithubGuardrail,
  createGithubIdentity,
  FileExternalDecisionStore,
  type ExternalDecisionStore,
  type GithubIdentity,
} from '../githubGuard/index.js';
import { getNextCronDate } from './cron.js';
import { hasUnpublishedWork } from './unpublishedWork.js';
import {
  createIssueWorkerPreflight,
  hasPullRequestSources,
  DEFAULT_NO_ISSUE_RETRY_MS,
  isIssueWorkerEnabled,
  NO_ELIGIBLE_ISSUES_CODE,
} from './issueWorker.js';
import {
  checkOrchRepoConfig,
  cleanupOrchStateDir,
  getGitHubRepoForCwd,
  listGitHubReposForCwd,
  launchPreparedOrchRun,
  listOrchRunDirs,
  pollOrchRunStatus,
  prepareOrchRunRecord,
  pruneOrphanedOrchStateDirs,
  resolveOrchBinary,
  resolveOrchWorkerConfig,
  type GitHubRepoRef,
  type GitRunner,
  type OrchWorkerConfigResult,
  type trySpawnViaSystemd,
} from './orchRunner.js';
import {
  DEFAULT_GRACE_PERIOD_MS,
  DEFAULT_MAX_CONCURRENT_GLOBAL,
  DEFAULT_MAX_DURATION_MS,
  evaluateQuotaPacedPlan,
  getBucketModelIssue,
  isAgyBucket,
  resolveActiveTimeWindow,
} from './quotaPacing.js';
import {
  computeNextQuotaPollMs,
  evaluateQuotaReady,
  type QuotaEvaluation,
} from './quotaReset.js';
import {
  type ActiveOrchRunRecord,
  defaultSchedulesPath,
  emptyScheduleState,
  MAX_RUNS_PER_JOB,
  recordHandledPr,
  type HandledPr,
  MAX_SHELL_OUTPUT_BYTES,
  type QuotaPacedBackoffState,
  ScheduleStore,
  truncateShellOutput,
  type PersistedScheduleState,
} from './store.js';
import {
  DEFAULT_ORCH_MAX_ISSUES,
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_TIMEOUT_MS,
  MIN_SHELL_TIMEOUT_MS,
  validateAction,
  validateCreateScheduleRequest,
  validateQuotaPacedAction,
  validateTrigger,
  validateUpdateScheduleRequest,
} from './validation.js';

/** Node.js setTimeout overflows above 2^31 - 1 ms (~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Longer than the time an agent takes to resume by itself after its background work ends. */
const RUN_SETTLE_MS = 4_000;
const RUN_SETTLE_POLL_MS = 250;
const DEFAULT_MAX_CONCURRENT_SHELL = 4;
const DEFAULT_ORCH_POLL_INTERVAL_MS = 1_500;
const SHELL_KILL_GRACE_MS = 2_000;
const TRUNCATION_PREFIX = '... [output truncated]\n';
export const QUOTA_PACED_CONCURRENCY_WAIT_MS = 60_000;
export const QUOTA_PACED_COMPLETED_COOLDOWN_MS = 60_000;
export const QUOTA_PACED_SHORT_RUN_THRESHOLD_MS = 2 * 60_000;
export const QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS = 2 * 60_000;
export const QUOTA_PACED_MAX_BACKOFF_MS = 60 * 60_000;
export const ORCH_LOCKED_RETRY_MS = 3 * 60_000;
const DEFAULT_ORCH_CONFIG_CACHE_TTL_MS = 60_000;
const OVERLAP_ACTIVE_STATUSES = new Set<ScheduleJobStatus>([
  'scheduled',
  'waiting_quota',
  'running',
]);
export const QUOTA_PACED_WRAP_UP_PROMPT =
  'Time budget for this autonomous run has been reached. Please wrap up your current step, commit or summarize any progress cleanly, and stop.';

export type QuotaPacedPreflightOkResult = {
  ok: true;
  prompt?: string;
  worktree?: boolean;
  issueNumber?: number;
  issueTitle?: string;
  /** Set by the scheduler to the repo the taken issues were matched against. */
  issueRepo?: string;
  /** Set when the picked item is a pull request; the issue fields describe it. */
  itemKind?: 'pr';
  prHeadSha?: string;
  /** The prompt already carries the GitHub guardrail and the issue passed the author check. */
  guardrailApplied?: boolean;
};

export type QuotaPacedPreflightResult =
  | QuotaPacedPreflightOkResult
  | {
      ok: false;
      reason: string;
      /** Machine-readable cause; `no_eligible_issues` is a benign "nothing to do" outcome. */
      code?: string;
      /** Extra human-readable context (e.g. why issues were skipped). */
      detail?: string;
      skippedIssues?: ScheduleSkippedIssue[];
      nextWakeupMs?: number;
      /** Third-party item the user has to approve before the run can start. */
      pendingApproval?: ExternalGithubItem & { contentHash: string; headSha?: string };
    };

export type QuotaPacedPreflightHook = (ctx: {
  job: ScheduleJob;
  trigger: QuotaPacedTrigger;
  decision: QuotaPacedDecision;
  nowMs: number;
  inFlightIssueNumbers?: ReadonlySet<number>;
  /** PRs that completed runs worked on, when the schedule picks pull requests. */
  handledPrs?: Readonly<Record<string, HandledPr>>;
  issueRepoKey?: string | null;
}) => Promise<QuotaPacedPreflightResult> | QuotaPacedPreflightResult;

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
  /** Machine-readable cause exposed to API clients alongside the message. */
  readonly code?: string;
  /** Optional extra context for the user (never required to interpret `code`). */
  readonly detail?: string;

  constructor(id: string, message?: string, opts: { code?: string; detail?: string } = {}) {
    super(message ?? `Schedule "${id}" is already running`);
    this.name = 'ScheduleBusyError';
    this.code = opts.code;
    this.detail = opts.detail;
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
    Partial<
      Pick<
        SessionManager,
        | 'getSessionCwd'
        | 'getSessionProjectCwd'
        | 'addEventHook'
        | 'addSessionRemovedHook'
        | 'gateExternalGithub'
        | 'cancelTurn'
        | 'hasRunningAgent'
        | 'retireSessionProcess'
        | 'hasPendingWork'
      >
    >;
  /** Automatic follow-ups of a finished turn (verification, handoff) that keep the run open. */
  hasPendingFollowUp?: (sessionId: string) => boolean;
  /** Gives up a handoff in progress, so a stopped run cannot continue in a new chat. */
  abortHandoff?: (sessionId: string) => void;
  notificationStore?: Pick<NotificationStore, 'push'>;
  shellRunner?: ShellRunner;
  validateCwd?: (cwd: string) => Promise<string>;
  maxConcurrentShell?: number;
  preflight?: QuotaPacedPreflightHook;
  githubIdentity?: GithubIdentity;
  externalDecisions?: ExternalDecisionStore;
  /** Whether a run's worktree holds changes that were never pushed. */
  hasUnpublishedWork?: (cwd: string) => Promise<boolean>;
  orchBinary?: string;
  orchStateRoot?: string;
  orchPollIntervalMs?: number;
  orchUseSystemdRun?: boolean;
  orchRunnerCommand?: (specPath: string) => string[];
  orchGitRunner?: GitRunner;
  orchTrySystemd?: typeof trySpawnViaSystemd;
  orchConfigCacheTtlMs?: number;
  resolveRepo?: (cwd: string) => Promise<GitHubRepoRef | null>;
}

type ScheduleListener = (ev: ScheduleStreamEvent) => void;

interface ActiveShellHandle {
  terminate: () => void;
}

interface ActiveOrchWatcher {
  jobId: string;
  runId: string;
  timer?: NodeJS.Timeout;
  polling: boolean;
  stopped: boolean;
  previousStatus: ScheduleJobStatus;
  triggeredBySchedule: boolean;
}

interface ActiveQuotaPacedRun {
  jobId: string;
  runId: string;
  sessionId?: string;
  bucket: QuotaBucketId;
  cwd?: string;
  issueNumber?: number;
  issueTitle?: string;
  issueRepo?: string;
  itemKind?: 'pr';
  startedAtMs: number;
  computedMaxDurationMs?: number;
  previousStatus: ScheduleJobStatus;
  triggeredBySchedule: boolean;
  wrapUpTimer?: NodeJS.Timeout;
  stopTimer?: NodeJS.Timeout;
  /** Set while a completed turn is held because the chat still has work to do. */
  settleTimer?: NodeJS.Timeout;
  /** Latest time the wrap-up may wait for a handoff or verification to end. */
  wrapUpDeferUntilMs?: number;
  wrapUpSent: boolean;
  wrapUpPendingDispatch: boolean;
  settled: boolean;
  unsubEvent?: () => void;
  unsubRemoved?: () => void;
}

interface HoldingRunRecord {
  issueNumber: number;
  issueTitle?: string;
  itemKind?: 'issue' | 'pr';
  runId: string;
  jobId: string;
  jobName: string;
  sessionId?: string;
  runStatus: ScheduleRunStatus;
  startedAt: number;
  finishedAt?: number;
  reason: HeldIssueReason;
  hasUnpublishedWork: boolean;
  releasable: boolean;
  worktreePath?: string;
  runRef?: ScheduleRun;
  repo?: string;
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function compareHoldingRecency(a: HoldingRunRecord, b: HoldingRunRecord): number {
  const aTime = a.finishedAt ?? a.startedAt;
  const bTime = b.finishedAt ?? b.startedAt;
  if (bTime !== aTime) return bTime - aTime;
  return b.startedAt - a.startedAt;
}

function summarizeHoldingGroups(groups: Map<number, HoldingRunRecord[]>): HeldIssue[] {
  const heldIssues: HeldIssue[] = [];
  for (const [issueNumber, records] of groups.entries()) {
    if (records.length === 0) continue;
    const inProgress = records
      .filter((r) => r.reason === 'in_progress')
      .sort((a, b) => b.startedAt - a.startedAt);
    const winner =
      inProgress[0] ?? [...records].sort(compareHoldingRecency)[0];
    const hasUnpublishedWork = records.some((r) => r.hasUnpublishedWork);
    heldIssues.push({
      issueNumber,
      ...(winner.issueTitle !== undefined ? { issueTitle: winner.issueTitle } : {}),
      ...(winner.itemKind ? { itemKind: winner.itemKind } : {}),
      runId: winner.runId,
      jobId: winner.jobId,
      jobName: winner.jobName,
      ...(winner.sessionId !== undefined ? { sessionId: winner.sessionId } : {}),
      runStatus: winner.runStatus,
      startedAt: winner.startedAt,
      ...(winner.finishedAt !== undefined ? { finishedAt: winner.finishedAt } : {}),
      reason: winner.reason,
      hasUnpublishedWork,
      releasable: winner.releasable,
      ...(winner.worktreePath !== undefined ? { worktreePath: winner.worktreePath } : {}),
    });
  }
  heldIssues.sort((a, b) => {
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return a.issueNumber - b.issueNumber;
  });
  return heldIssues;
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
    trigger: structuredClone(job.trigger),
    action: structuredClone(job.action),
    ...(job.quotaStatus ? { quotaStatus: structuredClone(job.quotaStatus) } : {}),
    ...(job.pendingExternalApproval ? { pendingExternalApproval: structuredClone(job.pendingExternalApproval) } : {}),
  };
}

function cloneRun(run: ScheduleRun): ScheduleRun {
  return {
    ...run,
    ...(run.decision ? { decision: structuredClone(run.decision) } : {}),
    ...(run.orchItems ? { orchItems: structuredClone(run.orchItems) } : {}),
  };
}

function isQuotaTrigger(
  trigger: ScheduleTrigger,
): trigger is Extract<ScheduleTrigger, { kind: 'quota_ready' | 'quota_paced' }> {
  return trigger.kind === 'quota_ready' || trigger.kind === 'quota_paced';
}

function isRecurringTrigger(trigger: ScheduleTrigger): boolean {
  return trigger.kind === 'interval' || trigger.kind === 'cron' || trigger.kind === 'quota_paced';
}

function bucketToAgent(bucket: QuotaBucketId): AgentType {
  if (bucket === 'claude') return 'claude';
  if (bucket === 'agy:gemini' || bucket === 'agy:claude') return 'agy';
  throw new Error(`Unsupported quota bucket "${bucket}"`);
}

function formatDurationCompact(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

function formatDecisionSummary(
  decision: QuotaPacedDecision,
  manual = false,
  issueNumber?: number,
  itemKind?: 'issue' | 'pr',
): string {
  const bucket = decision.selectedBucket ?? 'none';
  const cand = decision.candidates.find((c) => c.bucket === decision.selectedBucket);
  const parts: string[] = [];
  if (issueNumber !== undefined) {
    parts.push(`${itemKind === 'pr' ? 'PR ' : ''}#${issueNumber}`);
  }
  if (cand?.fiveHourRemaining !== undefined) {
    parts.push(`5h ${Math.round(cand.fiveHourRemaining)}%`);
  }
  if (cand?.weeklyRemaining !== undefined) {
    parts.push(`wk ${Math.round(cand.weeklyRemaining)}%`);
  }
  if (decision.activeWindowName) {
    parts.push(decision.activeWindowName);
  }
  if (decision.computedMaxDurationMs !== undefined) {
    parts.push(`cap ${formatDurationCompact(decision.computedMaxDurationMs)}`);
  }
  const base = parts.length > 0 ? `${bucket} (${parts.join(', ')})` : `${bucket}`;
  return manual ? `manual: ${base}` : base;
}

function buildQuotaStatusFromDecision(
  decision: QuotaPacedDecision,
  nowIso: string,
): ScheduleQuotaStatus {
  const primary =
    (decision.selectedBucket
      ? decision.candidates.find((c) => c.bucket === decision.selectedBucket)
      : undefined) ??
    decision.candidates.find(
      (c) => c.fiveHourRemaining !== undefined || c.weeklyRemaining !== undefined,
    );
  return {
    ...(primary?.fiveHourRemaining !== undefined
      ? { remainingFiveHourPct: primary.fiveHourRemaining }
      : {}),
    ...(primary?.weeklyRemaining !== undefined
      ? { remainingWeeklyPct: primary.weeklyRemaining }
      : {}),
    ...(primary?.fiveHourResetsAt ? { resetsAt: primary.fiveHourResetsAt } : {}),
    ...(!decision.shouldRun && decision.nextWakeupAt ? { nextCheckAt: decision.nextWakeupAt } : {}),
    checkedAt: nowIso,
    reason: decision.reason,
    note: decision.reason,
    decision: structuredClone(decision),
  };
}

const REPO_MISMATCH_CODE = 'repo_folder_mismatch';

/** An unknown repo on either side matches, so that nothing held by the folder is lost. */
function isOtherRepo(runRepo: string | null | undefined, repoKey: string | null | undefined): boolean {
  return Boolean(runRepo && repoKey && runRepo !== repoKey);
}

function withSkippedIssues(
  status: ScheduleQuotaStatus,
  result: Extract<QuotaPacedPreflightResult, { ok: false }>,
): ScheduleQuotaStatus {
  return result.skippedIssues ? { ...status, skippedIssues: result.skippedIssues } : status;
}

function normalizeCwdKey(cwd: string): string {
  return path.resolve(cwd);
}

function canonicalizeCwdPath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function getAutonomousRepoKind(action: ScheduleAction): 'orch' | 'issue_worker' | null {
  if (action.kind === 'orch') return 'orch';
  if (isIssueWorkerEnabled(action)) return 'issue_worker';
  return null;
}

function buildOrchEffectiveTrigger(
  trigger: QuotaPacedTrigger,
  workerBucket: QuotaBucketId,
): QuotaPacedTrigger {
  const existing = trigger.buckets.find((b) => b.bucket === workerBucket);
  const bucketCfg: QuotaPacedBucketConfig = existing
    ? {
        bucket: workerBucket,
        enabled: existing.enabled ?? true,
        ...(existing.priority !== undefined ? { priority: existing.priority } : {}),
        maxConcurrent: 1,
      }
    : { bucket: workerBucket, enabled: true, maxConcurrent: 1 };
  return {
    ...trigger,
    buckets: [bucketCfg],
  };
}

function stripDurationCap(decision: QuotaPacedDecision): QuotaPacedDecision {
  const { computedMaxDurationMs: _drop, ...rest } = decision;
  return rest;
}

function buildOverlapErrorMessage(
  targetKind: 'orch' | 'issue_worker',
  repoLabel: string,
  otherName: string,
): string {
  if (targetKind === 'orch') {
    return `Cannot enable orch schedule for ${repoLabel}: issue-worker schedule "${otherName}" is already active for the same repository. Pause or delete it first.`;
  }
  return `Cannot enable issue-worker schedule for ${repoLabel}: orch schedule "${otherName}" is already active for the same repository. Pause or delete it first.`;
}

export class SchedulerService {
  private readonly store: ScheduleStore;
  private readonly now: () => number;
  private readonly quotaService?: SchedulerDeps['quotaService'];
  private readonly sessionManager?: SchedulerDeps['sessionManager'];
  private readonly hasPendingFollowUp?: SchedulerDeps['hasPendingFollowUp'];
  private readonly hasUnpublishedWork: NonNullable<SchedulerDeps['hasUnpublishedWork']>;
  private readonly abortHandoff?: SchedulerDeps['abortHandoff'];
  private readonly notificationStore?: SchedulerDeps['notificationStore'];
  private readonly shellRunner: ShellRunner;
  private readonly validateCwd?: (cwd: string) => Promise<string>;
  private readonly maxConcurrentShell: number;
  private readonly preflight?: QuotaPacedPreflightHook;
  private readonly githubIdentity: GithubIdentity;
  private readonly externalDecisions: ExternalDecisionStore;
  private readonly orchBinary?: string;
  private readonly orchStateRoot?: string;
  private readonly orchPollIntervalMs: number;
  private readonly orchUseSystemdRun?: boolean;
  private readonly orchRunnerCommand?: (specPath: string) => string[];
  private readonly orchGitRunner?: GitRunner;
  private readonly orchTrySystemd?: typeof trySpawnViaSystemd;
  private readonly orchConfigCacheTtlMs: number;
  private readonly customResolveRepo?: (cwd: string) => Promise<GitHubRepoRef | null>;

  private state: PersistedScheduleState = emptyScheduleState();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private quotaPollTimer: NodeJS.Timeout | null = null;
  private readonly activeJobs = new Set<string>();
  private readonly preflightInFlightJobs = new Set<string>();
  private readonly preflightInFlightCwds = new Set<string>();
  private readonly activeQuotaPacedRuns = new Map<string, ActiveQuotaPacedRun>();
  private readonly activeOrchWatchers = new Map<string, ActiveOrchWatcher>();
  private readonly pendingOrchRuns = new Map<
    string,
    { jobId: string; cwd: string; selectedBucket?: QuotaBucketId }
  >();
  private readonly orchWorkerConfigCache = new Map<
    string,
    { value: OrchWorkerConfigResult; expiresAtMs: number }
  >();
  private mutationQueue: Array<() => void> = [];
  private mutationInFlight = false;
  private readonly quotaPacedCooldownUntilMs = new Map<string, number>();
  private readonly quotaPacedShortRunStreak = new Map<string, number>();
  private readonly quotaPacedFailStreak = new Map<string, number>();
  private readonly activePromises = new Set<Promise<void>>();
  private readonly activeShellHandles = new Set<ActiveShellHandle>();
  private readonly listeners = new Set<ScheduleListener>();
  private activeShellCount = 0;
  private readonly shellQueue: Array<(acquired: boolean) => void> = [];
  private started = false;
  private quotaPollInFlight = false;
  private pendingQuotaRepoll = false;
  private lastQuotaSnapshot: QuotaResponse | null = null;

  constructor(deps: SchedulerDeps = {}) {
    this.store = new ScheduleStore(deps.storePath ?? defaultSchedulesPath());
    this.now = deps.now ?? (() => Date.now());
    this.quotaService = deps.quotaService;
    this.sessionManager = deps.sessionManager;
    this.hasPendingFollowUp = deps.hasPendingFollowUp;
    this.hasUnpublishedWork = deps.hasUnpublishedWork ?? hasUnpublishedWork;
    this.abortHandoff = deps.abortHandoff;
    this.notificationStore = deps.notificationStore;
    this.shellRunner = deps.shellRunner ?? defaultShellRunner;
    this.validateCwd = deps.validateCwd;
    this.maxConcurrentShell = Math.max(
      1,
      Math.floor(deps.maxConcurrentShell ?? DEFAULT_MAX_CONCURRENT_SHELL),
    );
    this.githubIdentity = deps.githubIdentity ?? createGithubIdentity();
    this.externalDecisions =
      deps.externalDecisions ??
      new FileExternalDecisionStore(path.join(path.dirname(this.store.getPath()), 'external-github.json'));
    this.preflight =
      deps.preflight ??
      createIssueWorkerPreflight({ identity: this.githubIdentity, decisions: this.externalDecisions });
    this.orchBinary = deps.orchBinary;
    this.orchStateRoot =
      deps.orchStateRoot ?? path.join(path.dirname(this.store.getPath()), 'orch-runs');
    this.orchPollIntervalMs = Math.max(
      10,
      Math.floor(deps.orchPollIntervalMs ?? DEFAULT_ORCH_POLL_INTERVAL_MS),
    );
    this.orchUseSystemdRun = deps.orchUseSystemdRun;
    this.orchRunnerCommand = deps.orchRunnerCommand;
    this.orchGitRunner = deps.orchGitRunner;
    this.orchTrySystemd = deps.orchTrySystemd;
    this.orchConfigCacheTtlMs = Math.max(
      0,
      Math.floor(deps.orchConfigCacheTtlMs ?? DEFAULT_ORCH_CONFIG_CACHE_TTL_MS),
    );
    this.customResolveRepo = deps.resolveRepo;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.state = this.store.load();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let changed = this.restoreQuotaPacedBackoff(nowMs);

    // 1. Mark any stale running runs as failed (daemon restart interruption),
    //    except detached orch runs which we reattach to.
    const jobsById = new Map(this.state.jobs.map((j) => [j.id, j]));
    const reattachOrch: ActiveOrchRunRecord[] = [];
    const reattachRunIds = new Set<string>();
    const reattachJobIds = new Set<string>();
    const activeOrchMap = this.state.activeOrchRuns;
    for (const runs of Object.values(this.state.runs)) {
      for (const run of runs) {
        if (run.status === 'running') {
          const orchRecord = activeOrchMap?.[run.id];
          if (orchRecord && jobsById.has(run.jobId)) {
            reattachOrch.push(orchRecord);
            reattachRunIds.add(run.id);
            reattachJobIds.add(run.jobId);
            continue;
          }
          if (orchRecord && activeOrchMap) {
            delete activeOrchMap[run.id];
            changed = true;
          }
          run.status = 'failed';
          run.completedAt = nowIso;
          run.error = 'Interrupted by daemon restart';
          changed = true;
        }
      }
    }
    // Prune any activeOrchRuns entries whose run is no longer running,
    // while keeping detached runs whose job was deleted so they remain tracked until exit.
    if (activeOrchMap) {
      for (const [runId, orchRecord] of Object.entries(activeOrchMap)) {
        if (reattachRunIds.has(runId)) continue;
        if (!jobsById.has(orchRecord.jobId)) {
          reattachOrch.push(orchRecord);
          reattachRunIds.add(runId);
          continue;
        }
        delete activeOrchMap[runId];
        changed = true;
      }
    }
    // Every reattached orch job stays in activeJobs regardless of job.status (e.g. paused),
    // preventing resumeJob()/runNow() from launching a concurrent orch run.
    for (const jobId of reattachJobIds) {
      this.activeJobs.add(jobId);
    }
    if (!this.store.hadLoadError() && this.orchStateRoot) {
      pruneOrphanedOrchStateDirs(
        this.orchStateRoot,
        new Set(reattachOrch.map((r) => r.stateDir)),
      );
    }

    const toRunNow: Array<{ jobId: string; reason: string }> = [];

    // 2. Recover job states and evaluate missed runs.
    for (const job of this.state.jobs) {
      try {
        const actionCheck = validateAction(job.action);
        if (!actionCheck.ok) {
          throw new Error(`Invalid persisted action: ${actionCheck.error}`);
        }
        const triggerCheck = validateTrigger(job.trigger, {
          allowEmptyBuckets: actionCheck.value.kind === 'orch',
        });
        if (!triggerCheck.ok) {
          throw new Error(`Invalid persisted trigger: ${triggerCheck.error}`);
        }
        const compatCheck = validateQuotaPacedAction(triggerCheck.value, actionCheck.value);
        if (!compatCheck.ok) {
          throw new Error(`Invalid persisted schedule: ${compatCheck.error}`);
        }

        if (job.status === 'running') {
          if (reattachJobIds.has(job.id)) {
            continue;
          }
          if (job.trigger.kind === 'quota_paced') {
            job.status = 'waiting_quota';
            job.nextRunAt = undefined;
            job.lastError = 'Interrupted by daemon restart';
          } else if (isRecurringTrigger(job.trigger)) {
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

        if (job.status === 'scheduled' && !isQuotaTrigger(job.trigger)) {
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

    // 4. Reattach detached orch watchers (check immediately for runs finished while stopped).
    for (const record of reattachOrch) {
      this.attachOrchWatcher(record, { immediate: true });
    }

    // 5. Fire missed runs asynchronously.
    for (const entry of toRunNow) {
      this.scheduleTrackedLaunchIfNoConflict(entry.jobId, entry.reason);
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
    for (const active of [...this.activeQuotaPacedRuns.values()]) {
      this.cleanupActiveQuotaPacedRun(active);
      this.activeJobs.delete(active.jobId);
    }
    this.activeQuotaPacedRuns.clear();
    this.pendingOrchRuns.clear();
    // Stop watching detached orch runs WITHOUT killing them or deleting activeOrchRuns state.
    for (const watcher of [...this.activeOrchWatchers.values()]) {
      watcher.stopped = true;
      if (watcher.timer) {
        clearTimeout(watcher.timer);
        watcher.timer = undefined;
      }
      this.activeJobs.delete(watcher.jobId);
    }
    this.activeOrchWatchers.clear();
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

  async getHeldIssues(jobId: string): Promise<HeldIssuesResponse | null> {
    const job = this.findJob(jobId);
    if (!job) return null;
    if (job.action.kind !== 'new_session' || !job.action.cwd || !isIssueWorkerEnabled(job.action)) {
      return { heldIssues: [] };
    }
    const cwdKey = normalizeCwdKey(job.action.cwd);
    const repoKey = await this.resolveIssueRepoKey(job.action);
    const groups = await this.collectHoldingRuns(cwdKey, repoKey, true);
    return { heldIssues: summarizeHoldingGroups(groups) };
  }

  async releaseHeldIssue(
    jobId: string,
    issueNumber: number,
    opts?: ReleaseHeldIssueRequest,
  ): Promise<ReleaseHeldIssueResponse> {
    const job = this.findJob(jobId);
    if (!job) {
      throw new ScheduleNotFoundError(jobId);
    }
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      throw new ScheduleValidationError('Issue number must be a positive integer');
    }
    if (job.action.kind !== 'new_session' || !job.action.cwd || !isIssueWorkerEnabled(job.action)) {
      return { released: false, issueNumber, heldIssues: [] };
    }
    const cwdKey = normalizeCwdKey(job.action.cwd);
    const configuredRepo = job.action.issueWorker.repo;
    const repoKey = await this.resolveIssueRepoKey(job.action);
    const groups = await this.collectHoldingRuns(cwdKey, repoKey, true);
    const liveJob = this.findJob(jobId);
    if (!liveJob) {
      throw new ScheduleNotFoundError(jobId);
    }
    if (
      liveJob.action.kind !== 'new_session' ||
      !liveJob.action.cwd ||
      !isIssueWorkerEnabled(liveJob.action) ||
      normalizeCwdKey(liveJob.action.cwd) !== cwdKey ||
      liveJob.action.issueWorker.repo !== configuredRepo
    ) {
      return { released: false, issueNumber, heldIssues: [] };
    }

    const matching = groups.get(issueNumber);
    if (!matching || matching.length === 0) {
      return { released: false, issueNumber, heldIssues: summarizeHoldingGroups(groups) };
    }
    if (
      matching.some((r) => r.reason === 'in_progress') ||
      this.hasRunningIssueRun(cwdKey, repoKey, issueNumber)
    ) {
      throw new ScheduleBusyError(
        jobId,
        'Cannot release an issue with a run in progress',
        { code: 'in_progress' },
      );
    }
    // Without a repo of its own, a job must not release other jobs' runs of two different repos.
    const mixed = !repoKey && new Set(matching.flatMap((r) => r.repo ?? [])).size > 1;
    const kept = mixed ? matching.filter((r) => r.repo && r.jobId !== jobId) : [];

    const toRelease = matching.filter((r) => !kept.includes(r));
    const hasUnpublished = toRelease.some((r) => r.hasUnpublishedWork);
    if (hasUnpublished && !opts?.confirmUnpublished) {
      throw new ScheduleBusyError(
        jobId,
        'Worktree has uncommitted or unpushed work; confirmation required to release',
        { code: 'unpublished_work_confirmation_required' },
      );
    }

    const releasedAt = this.now();
    const modifiedRuns: ScheduleRun[] = [];
    for (const rec of toRelease) {
      const run = rec.runRef;
      if (!run || run.status === 'running' || run.releasedAt != null) continue;
      if (!this.findJob(rec.jobId) || !this.state.runs[rec.jobId]?.includes(run)) continue;
      run.releasedAt = releasedAt;
      modifiedRuns.push(run);
    }

    if (modifiedRuns.length > 0) {
      this.persist();
      for (const run of modifiedRuns) {
        this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      }
      this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
    }

    if (kept.length > 0) groups.set(issueNumber, kept);
    else groups.delete(issueNumber);
    return {
      released: modifiedRuns.length > 0,
      issueNumber,
      heldIssues: summarizeHoldingGroups(groups),
    };
  }

  subscribe(listener: ScheduleListener): () => void {
    listener({ type: 'snapshot', jobs: this.listJobs() });
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async createJob(rawReq: CreateScheduleRequest): Promise<ScheduleJob> {
    return this.withMutationLock(async () => {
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
      await this.assertRepoMatchesFolder(action);
      await this.assertNoSameRepoOverlap(action);
      const nowIso = new Date(nowMs).toISOString();
      const isQuota = isQuotaTrigger(req.trigger);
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
    });
  }

  async updateJob(id: string, rawReq: UpdateScheduleRequest): Promise<ScheduleJob> {
    return this.withMutationLock(async () => {
      const existing = this.findJob(id);
      if (!existing) throw new ScheduleNotFoundError(id);

      const validated = validateUpdateScheduleRequest(rawReq, {
        allowEmptyBuckets: existing.action.kind === 'orch',
      });
      if (!validated.ok) {
        throw new ScheduleValidationError(validated.error);
      }
      const req = validated.value;
      const nowMs = this.now();

      if (req.trigger !== undefined && this.activeJobs.has(id)) {
        throw new ScheduleBusyError(id);
      }

      const mergedCompat = validateQuotaPacedAction(
        req.trigger ?? existing.trigger,
        req.action ?? existing.action,
      );
      if (!mergedCompat.ok) {
        throw new ScheduleValidationError(mergedCompat.error);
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
      const postCompat = validateQuotaPacedAction(
        req.trigger ?? job.trigger,
        normalizedAction ?? job.action,
      );
      if (!postCompat.ok) {
        throw new ScheduleValidationError(postCompat.error);
      }

      // Renaming or changing the missed policy must stay possible on an already mismatched job.
      if (req.action !== undefined || req.trigger !== undefined) {
        await this.assertRepoMatchesFolder(normalizedAction ?? job.action);
      }

      const willBeActive =
        OVERLAP_ACTIVE_STATUSES.has(job.status) ||
        (req.trigger !== undefined && job.status !== 'paused' && job.status !== 'cancelled');
      if (willBeActive && (req.action !== undefined || req.trigger !== undefined)) {
        await this.assertNoSameRepoOverlap(normalizedAction ?? job.action, job.id);
      }

      // Re-lookup again after awaiting repo overlap check in case job was deleted/started concurrently.
      const liveJob = this.findJob(id);
      if (!liveJob) throw new ScheduleNotFoundError(id);
      if (req.trigger !== undefined && this.activeJobs.has(id)) {
        throw new ScheduleBusyError(id);
      }

      if (normalizedAction !== undefined) {
        if (liveJob.action.kind === 'orch') {
          this.invalidateOrchWorkerConfigCache(liveJob.action.cwd);
        }
        if (normalizedAction.kind === 'orch') {
          this.invalidateOrchWorkerConfigCache(normalizedAction.cwd);
        }
        liveJob.action = normalizedAction;
        delete liveJob.quotaStatus?.skippedIssues;
        this.clearPendingExternalApproval(liveJob);
        this.quotaPacedCooldownUntilMs.delete(liveJob.id);
        this.quotaPacedShortRunStreak.delete(liveJob.id);
        this.quotaPacedFailStreak.delete(liveJob.id);
        if (liveJob.trigger.kind === 'quota_paced' && liveJob.status === 'waiting_quota') {
          liveJob.nextRunAt = undefined;
          if (liveJob.quotaStatus) {
            liveJob.quotaStatus = { ...liveJob.quotaStatus, nextCheckAt: undefined };
          }
        }
      }
      if (req.name !== undefined) {
        liveJob.name = req.name;
      }
      if (req.missedPolicy !== undefined) {
        liveJob.missedPolicy = req.missedPolicy;
      }

      let triggerChanged = false;
      if (req.trigger !== undefined) {
        liveJob.trigger = req.trigger;
        triggerChanged = true;
        delete this.state.quotaWaitMeta[liveJob.id];
        this.quotaPacedCooldownUntilMs.delete(liveJob.id);
        this.quotaPacedShortRunStreak.delete(liveJob.id);
        this.quotaPacedFailStreak.delete(liveJob.id);
        liveJob.quotaStatus = undefined;
        if (liveJob.status !== 'paused' && liveJob.status !== 'cancelled' && liveJob.status !== 'running') {
          if (isQuotaTrigger(req.trigger)) {
            liveJob.status = 'waiting_quota';
            liveJob.nextRunAt = undefined;
          } else {
            liveJob.status = 'scheduled';
            liveJob.nextRunAt = this.computeNextRunAt(req.trigger, nowMs);
          }
        } else if (liveJob.status === 'paused' || liveJob.status === 'cancelled') {
          liveJob.nextRunAt = undefined;
        }
      }

      liveJob.updatedAt = new Date(nowMs).toISOString();
      this.persist();
      this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });

      if (this.started) {
        if (triggerChanged) {
          this.clearJobTimer(liveJob.id);
          if (liveJob.status === 'scheduled') {
            this.armJobTimer(liveJob);
          }
          this.ensureQuotaPollScheduled(liveJob.status === 'waiting_quota');
        } else if (
          normalizedAction !== undefined &&
          liveJob.trigger.kind === 'quota_paced' &&
          liveJob.status === 'waiting_quota'
        ) {
          this.ensureQuotaPollScheduled(true);
        }
      }

      return cloneJob(liveJob);
    });
  }

  deleteJob(id: string): void {
    const idx = this.state.jobs.findIndex((j) => j.id === id);
    if (idx === -1) throw new ScheduleNotFoundError(id);

    this.clearJobTimer(id);
    const releasedLock = this.cancelActiveQuotaPacedForJob(id, 'Schedule deleted');
    // Keep detached orch watchers, activeOrchRuns, and pendingOrchRuns active until exit.json
    // arrives so repo/bucket/agy overlap guards remain accurate until the process actually finishes.
    this.quotaPacedCooldownUntilMs.delete(id);
    this.quotaPacedShortRunStreak.delete(id);
    this.quotaPacedFailStreak.delete(id);
    this.state.jobs.splice(idx, 1);
    delete this.state.runs[id];
    delete this.state.quotaWaitMeta[id];
    delete this.state.externalApprovalHashes?.[id];
    delete this.state.externalApprovalHeadShas?.[id];
    this.persist();
    this.broadcast({ type: 'job_deleted', id });

    if (this.started) {
      this.ensureQuotaPollScheduled(releasedLock);
    }
  }

  pauseJob(id: string): ScheduleJob {
    const job = this.findJob(id);
    if (!job) throw new ScheduleNotFoundError(id);

    this.clearJobTimer(id);
    const releasedLock = this.cancelActiveQuotaPacedForJob(id, 'Schedule paused');
    this.quotaPacedCooldownUntilMs.delete(id);
    this.quotaPacedShortRunStreak.delete(id);
    this.quotaPacedFailStreak.delete(id);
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
      this.ensureQuotaPollScheduled(releasedLock);
    }

    return cloneJob(job);
  }

  async resumeJob(id: string): Promise<ScheduleJob> {
    return this.withMutationLock(async () => {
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

      await this.assertNoSameRepoOverlap(job.action, job.id);
      const liveJob = this.findJob(id);
      if (!liveJob) throw new ScheduleNotFoundError(id);
      if (this.activeJobs.has(id)) {
        throw new ScheduleBusyError(id);
      }
      if (liveJob.action.kind === 'orch') {
        this.invalidateOrchWorkerConfigCache(liveJob.action.cwd);
      }

      delete this.state.quotaWaitMeta[id];
      this.quotaPacedCooldownUntilMs.delete(id);
      this.quotaPacedShortRunStreak.delete(id);
      this.quotaPacedFailStreak.delete(id);
      if (isQuotaTrigger(liveJob.trigger)) {
        liveJob.status = 'waiting_quota';
        liveJob.nextRunAt = undefined;
      } else {
        liveJob.status = 'scheduled';
        liveJob.nextRunAt = this.computeNextRunAt(liveJob.trigger, nowMs);
      }
      liveJob.lastError = undefined;
      liveJob.updatedAt = new Date(nowMs).toISOString();
      this.persist();
      this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });

      if (this.started) {
        if (liveJob.status === 'waiting_quota') {
          this.ensureQuotaPollScheduled(true);
        } else {
          this.armJobTimer(liveJob);
        }
      }

      return cloneJob(liveJob);
    });
  }

  async decideExternalApproval(id: string, req: DecideExternalApprovalRequest): Promise<ScheduleJob> {
    return this.withMutationLock(async () => {
      const job = this.findJob(id);
      if (!job) throw new ScheduleNotFoundError(id);
      if (
        !req ||
        typeof req.key !== 'string' ||
        !req.key ||
        (req.decision !== 'approve' && req.decision !== 'reject')
      ) {
        throw new ScheduleValidationError('Body must be { key: string, decision: "approve" | "reject" }');
      }
      const pending = job.pendingExternalApproval;
      const hash = this.state.externalApprovalHashes?.[id];
      if (!pending || pending.key !== req.key || (req.decision === 'approve' && !hash)) {
        throw new ScheduleBusyError(id, 'No approval is pending for this item', {
          code: 'external_approval_not_pending',
        });
      }
      // Throws on a failed write, so the request stays pending.
      const approve = req.decision === 'approve';
      this.externalDecisions.set(
        pending,
        approve ? 'approved' : 'rejected',
        hash,
        approve ? this.state.externalApprovalHeadShas?.[id] : undefined,
      );

      const nowIso = new Date(this.now()).toISOString();
      this.clearPendingExternalApproval(job);
      const wake = job.status === 'waiting_quota';
      if (wake) {
        this.quotaPacedCooldownUntilMs.delete(id);
        job.nextRunAt = nowIso;
        if (job.quotaStatus) job.quotaStatus = { ...job.quotaStatus, nextCheckAt: undefined };
      }
      job.updatedAt = nowIso;
      this.persist();
      this.broadcast({ type: 'job_updated', job: cloneJob(job) });
      if (wake && this.started) this.ensureQuotaPollScheduled(true);
      return cloneJob(job);
    });
  }

  private clearPendingExternalApproval(job: ScheduleJob): void {
    delete job.pendingExternalApproval;
    delete this.state.externalApprovalHashes?.[job.id];
    delete this.state.externalApprovalHeadShas?.[job.id];
  }

  /**
   * Keeps the pending approval in step with a preflight outcome. Errors without a definitive
   * answer (e.g. `gh` failing) leave it untouched, so the user is not notified again.
   */
  private applyPreflightApproval(job: ScheduleJob, result: QuotaPacedPreflightResult): void {
    if (result.ok || result.code === NO_ELIGIBLE_ISSUES_CODE) {
      this.clearPendingExternalApproval(job);
      return;
    }
    if (!result.pendingApproval) return;
    if (job.action.kind !== 'new_session' || !job.action.requireApprovalForExternalGithub) return;

    const { contentHash, headSha, ...item } = result.pendingApproval;
    const hashes = (this.state.externalApprovalHashes ??= Object.create(null) as Record<string, string>);
    const previous = job.pendingExternalApproval;
    const sameKey = previous?.key === item.key;
    const headShas = (this.state.externalApprovalHeadShas ??= Object.create(null) as Record<string, string>);
    if (sameKey && hashes[job.id] === contentHash && headShas[job.id] === headSha) return;

    job.pendingExternalApproval = {
      ...item,
      requestedAt: sameKey ? previous.requestedAt : new Date(this.now()).toISOString(),
    };
    hashes[job.id] = contentHash;
    if (headSha) headShas[job.id] = headSha;
    else delete headShas[job.id];
    this.persist();
    this.notificationStore?.push({
      sessionId: '',
      scheduleId: job.id,
      agent: job.action.agent,
      cwd: job.action.cwd,
      preview: `Schedule "${job.name}" needs approval: ${item.kind === 'pr' ? 'PR' : 'issue'} #${item.number} "${item.title}" by ${item.author ? `@${item.author}` : 'an unknown author'}`,
      kind: 'question',
    });
  }

  /** The preflight hook, guarded by the folder check and matched against the issue repository. */
  private async runPreflight(
    ctx: Omit<Parameters<QuotaPacedPreflightHook>[0], 'inFlightIssueNumbers'>,
    cwdKey?: string,
  ): Promise<QuotaPacedPreflightResult> {
    const { action } = ctx.job;
    const mismatch = await this.findRepoMismatch(action);
    if (mismatch) {
      return {
        ok: false,
        reason: mismatch,
        code: REPO_MISMATCH_CODE,
        nextWakeupMs:
          (isIssueWorkerEnabled(action) ? action.issueWorker.noIssueRetryMs : undefined) ??
          DEFAULT_NO_ISSUE_RETRY_MS,
      };
    }
    const repoKey = isIssueWorkerEnabled(action) ? await this.resolveIssueRepoKey(action) : null;
    const inFlightIssueNumbers = await this.getTakenIssueNumbers(action, repoKey, cwdKey);
    const handledPrs =
      isIssueWorkerEnabled(action) && hasPullRequestSources(action.issueWorker)
        ? structuredClone({ ...this.state.handledPrs })
        : undefined;
    const result = await this.preflight!({
      ...ctx,
      inFlightIssueNumbers,
      ...(handledPrs ? { handledPrs, issueRepoKey: repoKey } : {}),
    });
    return result.ok && repoKey ? { ...result, issueRepo: repoKey } : result;
  }

  /** An issue prompt that skipped the author check must not start on a gated schedule. */
  private isUncheckedIssueRun(action: ScheduleAction, result: QuotaPacedPreflightOkResult): boolean {
    return (
      isIssueWorkerEnabled(action) &&
      Boolean(action.requireApprovalForExternalGithub) &&
      !result.guardrailApplied
    );
  }

  private async withGithubGuardrail(prompt: string, cwd: string): Promise<string> {
    const login = await this.githubIdentity.login(cwd);
    return `${prompt}\n\n${buildExternalGithubGuardrail(login)}`;
  }

  async runNow(id: string): Promise<ScheduleRun> {
    const initial = await this.withMutationLock(async () => {
      const job = this.findJob(id);
      if (!job) throw new ScheduleNotFoundError(id);
      if (this.activeJobs.has(id) || this.preflightInFlightJobs.has(id)) {
        throw new ScheduleBusyError(id);
      }
      await this.assertNoSameRepoOverlap(job.action, job.id);
      const liveJobAfterOverlap = this.findJob(id);
      if (!liveJobAfterOverlap) throw new ScheduleNotFoundError(id);
      if (this.activeJobs.has(id) || this.preflightInFlightJobs.has(id)) {
        throw new ScheduleBusyError(id);
      }
      if (liveJobAfterOverlap.trigger.kind !== 'quota_paced') {
        const run = this.launchRun(id, 'manual', false);
        if (!run) {
          throw new ScheduleBusyError(id);
        }
        return { done: true as const, run: cloneRun(run) };
      }
      if (liveJobAfterOverlap.action.kind === 'orch') {
        return {
          done: false as const,
          mode: 'orch' as const,
          expectedCwd: liveJobAfterOverlap.action.cwd,
        };
      }
      const decision = this.resolveManualQuotaPacedDecision(
        liveJobAfterOverlap,
        liveJobAfterOverlap.trigger,
      );
      if (!(this.preflight && isIssueWorkerEnabled(liveJobAfterOverlap.action))) {
        this.quotaPacedCooldownUntilMs.delete(id);
        this.quotaPacedShortRunStreak.delete(id);
        this.quotaPacedFailStreak.delete(id);
        const run = this.launchRun(id, 'manual', false, decision);
        if (!run) {
          throw new ScheduleBusyError(id);
        }
        return { done: true as const, run: cloneRun(run) };
      }
      const cwdKey = normalizeCwdKey(liveJobAfterOverlap.action.cwd);
      if (this.preflightInFlightCwds.has(cwdKey)) {
        throw new ScheduleBusyError(
          id,
          'Another autonomous run preflight is already active for this repository',
        );
      }
      this.preflightInFlightJobs.add(id);
      this.preflightInFlightCwds.add(cwdKey);
      return {
        done: false as const,
        mode: 'issue_worker' as const,
        jobSnapshot: cloneJob(liveJobAfterOverlap),
        triggerSnapshot: structuredClone(liveJobAfterOverlap.trigger),
        decision,
        cwdKey,
      };
    });

    if (initial.done) {
      return initial.run;
    }

    if (initial.mode === 'orch') {
      // Bypass cache on manual run so previously cached errors can recover immediately.
      const workerConfig = await resolveOrchWorkerConfig(initial.expectedCwd, {
        gitRunner: this.orchGitRunner,
      });
      if (workerConfig.ok) {
        if (this.orchConfigCacheTtlMs > 0) {
          this.orchWorkerConfigCache.set(canonicalizeCwdPath(initial.expectedCwd), {
            value: workerConfig,
            expiresAtMs: this.now() + this.orchConfigCacheTtlMs,
          });
        }
      } else {
        this.invalidateOrchWorkerConfigCache(initial.expectedCwd);
        throw new ScheduleValidationError(workerConfig.error);
      }
      return this.withMutationLock(async () => {
        const launchOrchJob = this.findJob(id);
        if (!launchOrchJob) throw new ScheduleNotFoundError(id);
        if (this.activeJobs.has(id)) throw new ScheduleBusyError(id);
        if (
          launchOrchJob.trigger.kind !== 'quota_paced' ||
          launchOrchJob.action.kind !== 'orch'
        ) {
          throw new ScheduleValidationError('Schedule configuration changed during orch config check');
        }
        if (launchOrchJob.action.cwd !== initial.expectedCwd) {
          throw new ScheduleValidationError('Schedule cwd changed during orch config check');
        }
        await this.assertNoSameRepoOverlap(launchOrchJob.action, launchOrchJob.id);
        const finalJob = this.findJob(id);
        if (!finalJob) throw new ScheduleNotFoundError(id);
        if (this.activeJobs.has(id)) throw new ScheduleBusyError(id);
        if (
          finalJob.trigger.kind !== 'quota_paced' ||
          finalJob.action.kind !== 'orch' ||
          finalJob.action.cwd !== initial.expectedCwd
        ) {
          throw new ScheduleValidationError('Schedule configuration changed during orch config check');
        }
        const effectiveTrigger = buildOrchEffectiveTrigger(
          finalJob.trigger,
          workerConfig.bucket,
        );
        const decision = stripDurationCap(
          this.resolveManualQuotaPacedDecision(finalJob, effectiveTrigger),
        );
        this.quotaPacedCooldownUntilMs.delete(id);
        this.quotaPacedShortRunStreak.delete(id);
        this.quotaPacedFailStreak.delete(id);
        const run = this.launchRun(id, 'manual', false, decision);
        if (!run) {
          throw new ScheduleBusyError(id);
        }
        return cloneRun(run);
      });
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let preflightResult: QuotaPacedPreflightResult;
    try {
      preflightResult = await this.runPreflight(
        {
          job: initial.jobSnapshot,
          trigger: initial.triggerSnapshot,
          decision: structuredClone(initial.decision),
          nowMs,
        },
        initial.cwdKey,
      );
    } catch (err) {
      const reason = `Preflight check failed: ${(err as Error).message || 'Unknown error'}`;
      const liveJob = this.findJob(id);
      if (liveJob) {
        const deferredDecision: QuotaPacedDecision = {
          ...initial.decision,
          shouldRun: false,
          reason,
          nextWakeupReason: 'poll_fallback',
        };
        liveJob.quotaStatus = buildQuotaStatusFromDecision(deferredDecision, nowIso);
        liveJob.updatedAt = nowIso;
        this.persist();
        this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
      }
      throw new ScheduleBusyError(id, reason);
    } finally {
      this.preflightInFlightJobs.delete(id);
      this.preflightInFlightCwds.delete(initial.cwdKey);
    }

    return this.withMutationLock(async () => {
      const postJob = this.findJob(id);
      if (!postJob) throw new ScheduleNotFoundError(id);
      if (this.activeJobs.has(id)) throw new ScheduleBusyError(id);
      if (postJob.trigger.kind !== 'quota_paced' || !isIssueWorkerEnabled(postJob.action)) {
        throw new ScheduleValidationError(
          'Schedule trigger or issueWorker configuration changed during preflight',
        );
      }
      this.applyPreflightApproval(postJob, preflightResult);
      if (!preflightResult.ok) {
        const deferredDecision: QuotaPacedDecision = {
          ...initial.decision,
          shouldRun: false,
          reason: preflightResult.reason,
          nextWakeupReason: 'poll_fallback',
        };
        postJob.quotaStatus = withSkippedIssues(
          buildQuotaStatusFromDecision(deferredDecision, nowIso),
          preflightResult,
        );
        postJob.updatedAt = nowIso;
        this.persist();
        this.broadcast({ type: 'job_updated', job: cloneJob(postJob) });
        throw new ScheduleBusyError(id, preflightResult.reason, {
          code: preflightResult.code,
          detail: preflightResult.detail,
        });
      }
      const postCwdKey = normalizeCwdKey(postJob.action.cwd);
      if (
        preflightResult.issueNumber !== undefined &&
        this.getInFlightIssueNumbers(postCwdKey, preflightResult.issueRepo).has(preflightResult.issueNumber)
      ) {
        const noun = preflightResult.itemKind === 'pr' ? 'Pull request' : 'Issue';
        const reason = `${noun} #${preflightResult.issueNumber} is already in flight`;
        throw new ScheduleBusyError(id, reason);
      }
      await this.assertNoSameRepoOverlap(postJob.action, postJob.id);
      const finalJob = this.findJob(id);
      if (!finalJob) throw new ScheduleNotFoundError(id);
      if (this.activeJobs.has(id)) throw new ScheduleBusyError(id);
      if (finalJob.trigger.kind !== 'quota_paced' || !isIssueWorkerEnabled(finalJob.action)) {
        throw new ScheduleValidationError(
          'Schedule trigger or issueWorker configuration changed during preflight',
        );
      }
      if (this.isUncheckedIssueRun(finalJob.action, preflightResult)) {
        throw new ScheduleValidationError('Schedule configuration changed during preflight');
      }
      const decision = this.resolveManualQuotaPacedDecision(finalJob, finalJob.trigger);
      this.quotaPacedCooldownUntilMs.delete(id);
      this.quotaPacedShortRunStreak.delete(id);
      this.quotaPacedFailStreak.delete(id);
      const run = this.launchRun(id, 'manual', false, decision, preflightResult);
      if (!run) {
        throw new ScheduleBusyError(id);
      }
      return cloneRun(run);
    });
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
      (j) => j.status === 'waiting_quota' && isQuotaTrigger(j.trigger) && !this.activeJobs.has(j.id),
    );
    if (waiting.length === 0) {
      this.clearQuotaPollTimer();
      return;
    }

    if (!this.quotaService) {
      return;
    }

    const preCheckNowMs = this.now();
    let earliestCooldownMs = Infinity;
    let hasEligibleJob = false;
    let cooldownStateChanged = false;
    for (const job of waiting) {
      if (job.trigger.kind === 'quota_paced') {
        const cooldownUntil = this.quotaPacedCooldownUntilMs.get(job.id);
        if (cooldownUntil !== undefined && preCheckNowMs < cooldownUntil) {
          earliestCooldownMs = Math.min(earliestCooldownMs, cooldownUntil - preCheckNowMs);
          if (!job.nextRunAt) {
            const wakeupIso = new Date(cooldownUntil).toISOString();
            job.nextRunAt = wakeupIso;
            if (job.quotaStatus) {
              job.quotaStatus = { ...job.quotaStatus, nextCheckAt: wakeupIso };
            }
            cooldownStateChanged = true;
          }
          continue;
        }
      }
      hasEligibleJob = true;
      break;
    }
    if (!hasEligibleJob && Number.isFinite(earliestCooldownMs)) {
      if (cooldownStateChanged) {
        this.persist();
      }
      if (this.started) {
        this.scheduleQuotaPollIn(earliestCooldownMs);
      }
      return;
    }

    this.quotaPollInFlight = true;
    this.clearQuotaPollTimer();
    try {
      const quota = await this.quotaService.getQuota(true);
      this.lastQuotaSnapshot = quota;
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      let minDelayMs = Infinity;
      let stateChanged = false;
      const toFireQuotaReady: Array<{ jobId: string; triggerReason: string }> = [];

      for (const job of waiting) {
        // Re-check live state in case the job was paused/deleted/started while awaiting.
        const liveJob = this.findJob(job.id);
        if (
          !liveJob ||
          liveJob.status !== 'waiting_quota' ||
          !isQuotaTrigger(liveJob.trigger) ||
          this.activeJobs.has(liveJob.id)
        ) {
          continue;
        }

        if (liveJob.trigger.kind === 'quota_paced') {
          const trigger = liveJob.trigger;
          const cooldownUntil = this.quotaPacedCooldownUntilMs.get(liveJob.id);
          if (cooldownUntil !== undefined) {
            if (nowMs < cooldownUntil) {
              const remainingMs = cooldownUntil - nowMs;
              const wakeupIso = new Date(cooldownUntil).toISOString();
              liveJob.nextRunAt = wakeupIso;
              if (liveJob.quotaStatus) {
                liveJob.quotaStatus = { ...liveJob.quotaStatus, nextCheckAt: wakeupIso };
              }
              minDelayMs = Math.min(minDelayMs, remainingMs);
              stateChanged = true;
              continue;
            }
            this.quotaPacedCooldownUntilMs.delete(liveJob.id);
            stateChanged = true;
          }

          const cwdKey =
            liveJob.action.kind === 'new_session' || liveJob.action.kind === 'orch'
              ? normalizeCwdKey(liveJob.action.cwd)
              : undefined;
          const conc = this.getQuotaPacedConcurrency(liveJob.id);
          const preflightBusy =
            this.preflightInFlightJobs.has(liveJob.id) ||
            (cwdKey !== undefined && this.preflightInFlightCwds.has(cwdKey));
          if ((cwdKey && conc.activeCwds.has(cwdKey)) || preflightBusy) {
            const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
            const repoReason = 'Another autonomous run is already active for this repository';
            const decision: QuotaPacedDecision = {
              shouldRun: false,
              reason: repoReason,
              nextWakeupAt: wakeupIso,
              nextWakeupReason: 'concurrency_wait',
              candidates: [],
            };
            liveJob.quotaStatus = buildQuotaStatusFromDecision(decision, nowIso);
            liveJob.nextRunAt = wakeupIso;
            liveJob.updatedAt = nowIso;
            stateChanged = true;
            minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
            this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
            continue;
          }

          if (liveJob.action.kind === 'orch') {
            let orchBinOk = true;
            let orchErr = '';
            try {
              resolveOrchBinary({ binary: this.orchBinary });
            } catch (err) {
              orchBinOk = false;
              orchErr = (err as Error).message || 'Failed to resolve orch binary';
            }
            if (!orchBinOk) {
              const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
              liveJob.lastError = orchErr;
              liveJob.quotaStatus = {
                ...(liveJob.quotaStatus ?? {}),
                checkedAt: nowIso,
                nextCheckAt: wakeupIso,
                reason: orchErr,
                note: orchErr,
              };
              liveJob.nextRunAt = wakeupIso;
              liveJob.updatedAt = nowIso;
              stateChanged = true;
              minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
              this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
              continue;
            }

            const expectedCwd = liveJob.action.cwd;
            const workerConfig = await this.getCachedOrchWorkerConfig(expectedCwd, nowMs);
            const postJob = this.findJob(liveJob.id);
            if (
              !postJob ||
              postJob.status !== 'waiting_quota' ||
              postJob.trigger.kind !== 'quota_paced' ||
              postJob.action.kind !== 'orch' ||
              this.activeJobs.has(postJob.id)
            ) {
              continue;
            }
            if (postJob.action.cwd !== expectedCwd) {
              this.pendingQuotaRepoll = true;
              continue;
            }
            if (!workerConfig.ok) {
              const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
              postJob.lastError = workerConfig.error;
              postJob.quotaStatus = {
                ...(postJob.quotaStatus ?? {}),
                checkedAt: nowIso,
                nextCheckAt: wakeupIso,
                reason: workerConfig.error,
                note: workerConfig.error,
              };
              postJob.nextRunAt = wakeupIso;
              postJob.updatedAt = nowIso;
              stateChanged = true;
              minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
              this.broadcast({ type: 'job_updated', job: cloneJob(postJob) });
              continue;
            }

            // Clear any stale binary/config error once checks succeed, even if quota isn't ready yet.
            if (postJob.lastError !== undefined) {
              postJob.lastError = undefined;
              stateChanged = true;
            }

            const overlapError = await this.findSameRepoOverlapError(postJob.action, postJob.id);
            const postOverlapJob = this.findJob(liveJob.id);
            if (
              !postOverlapJob ||
              postOverlapJob.status !== 'waiting_quota' ||
              postOverlapJob.trigger.kind !== 'quota_paced' ||
              postOverlapJob.action.kind !== 'orch' ||
              this.activeJobs.has(postOverlapJob.id)
            ) {
              continue;
            }
            if (postOverlapJob.action.cwd !== expectedCwd) {
              this.pendingQuotaRepoll = true;
              continue;
            }
            if (overlapError) {
              const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
              postOverlapJob.lastError = overlapError;
              postOverlapJob.quotaStatus = {
                ...(postOverlapJob.quotaStatus ?? {}),
                checkedAt: nowIso,
                nextCheckAt: wakeupIso,
                reason: overlapError,
                note: overlapError,
              };
              postOverlapJob.nextRunAt = wakeupIso;
              postOverlapJob.updatedAt = nowIso;
              stateChanged = true;
              minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
              this.broadcast({ type: 'job_updated', job: cloneJob(postOverlapJob) });
              continue;
            }

            const postCwdKey = normalizeCwdKey(postOverlapJob.action.cwd);
            const postConc = this.getQuotaPacedConcurrency(postOverlapJob.id);
            if (postConc.activeCwds.has(postCwdKey) || this.preflightInFlightCwds.has(postCwdKey)) {
              const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
              const repoReason = 'Another autonomous run is already active for this repository';
              const deferredDecision: QuotaPacedDecision = {
                shouldRun: false,
                reason: repoReason,
                nextWakeupAt: wakeupIso,
                nextWakeupReason: 'concurrency_wait',
                candidates: [],
              };
              postOverlapJob.quotaStatus = buildQuotaStatusFromDecision(deferredDecision, nowIso);
              postOverlapJob.nextRunAt = wakeupIso;
              postOverlapJob.updatedAt = nowIso;
              stateChanged = true;
              minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
              this.broadcast({ type: 'job_updated', job: cloneJob(postOverlapJob) });
              continue;
            }

            const effectiveTrigger = buildOrchEffectiveTrigger(
              postOverlapJob.trigger,
              workerConfig.bucket,
            );
            const busyBuckets = new Set<QuotaBucketId>();
            for (const cfg of effectiveTrigger.buckets) {
              const activeCount = postConc.bucketCounts.get(cfg.bucket) ?? 0;
              if (activeCount >= 1) {
                busyBuckets.add(cfg.bucket);
              }
            }
            const orchDecision = stripDurationCap(
              evaluateQuotaPacedPlan(effectiveTrigger, quota, {
                nowMs,
                busyBuckets,
                agyBusy: postConc.agyBusy,
                globalActiveRuns: postConc.globalActiveRuns,
              }),
            );
            if (orchDecision.shouldRun && orchDecision.selectedBucket) {
              postOverlapJob.lastError = undefined;
              postOverlapJob.quotaStatus = buildQuotaStatusFromDecision(orchDecision, nowIso);
              postOverlapJob.nextRunAt = undefined;
              postOverlapJob.updatedAt = nowIso;
              stateChanged = false;
              this.launchRun(postOverlapJob.id, 'quota_paced', true, orchDecision);
            } else {
              postOverlapJob.quotaStatus = buildQuotaStatusFromDecision(orchDecision, nowIso);
              postOverlapJob.nextRunAt = orchDecision.nextWakeupAt;
              postOverlapJob.updatedAt = nowIso;
              stateChanged = true;
              if (orchDecision.nextWakeupAt) {
                const targetMs = Date.parse(orchDecision.nextWakeupAt);
                if (Number.isFinite(targetMs)) {
                  minDelayMs = Math.min(minDelayMs, Math.max(0, targetMs - nowMs));
                }
              }
              this.broadcast({ type: 'job_updated', job: cloneJob(postOverlapJob) });
            }
            continue;
          }

          if (isIssueWorkerEnabled(liveJob.action)) {
            const overlapError = await this.findSameRepoOverlapError(liveJob.action, liveJob.id);
            const postOverlapJob = this.findJob(liveJob.id);
            if (
              !postOverlapJob ||
              postOverlapJob.status !== 'waiting_quota' ||
              postOverlapJob.trigger.kind !== 'quota_paced' ||
              this.activeJobs.has(postOverlapJob.id)
            ) {
              continue;
            }
            if (overlapError) {
              const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
              postOverlapJob.lastError = overlapError;
              postOverlapJob.quotaStatus = {
                ...(postOverlapJob.quotaStatus ?? {}),
                checkedAt: nowIso,
                nextCheckAt: wakeupIso,
                reason: overlapError,
                note: overlapError,
              };
              postOverlapJob.nextRunAt = wakeupIso;
              postOverlapJob.updatedAt = nowIso;
              stateChanged = true;
              minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
              this.broadcast({ type: 'job_updated', job: cloneJob(postOverlapJob) });
              continue;
            }
          }

          const busyBuckets = new Set<QuotaBucketId>();
          for (const cfg of trigger.buckets) {
            const activeCount = conc.bucketCounts.get(cfg.bucket) ?? 0;
            const limit = isAgyBucket(cfg.bucket) ? 1 : (cfg.maxConcurrent ?? 1);
            if (activeCount >= limit) {
              busyBuckets.add(cfg.bucket);
            }
          }

          const decision = evaluateQuotaPacedPlan(trigger, quota, {
            nowMs,
            busyBuckets,
            agyBusy: conc.agyBusy,
            globalActiveRuns: conc.globalActiveRuns,
            ...(liveJob.action.kind === 'new_session'
              ? { newSessionModel: { actionModel: liveJob.action.model } }
              : {}),
          });

          if (decision.shouldRun && decision.selectedBucket) {
            let preflightOk: QuotaPacedPreflightOkResult | undefined;
            if (this.preflight) {
              this.preflightInFlightJobs.add(liveJob.id);
              if (cwdKey) this.preflightInFlightCwds.add(cwdKey);
              let preflightResult: QuotaPacedPreflightResult;
              try {
                preflightResult = await this.runPreflight(
                  {
                    job: cloneJob(liveJob),
                    trigger: structuredClone(trigger),
                    decision: structuredClone(decision),
                    nowMs,
                  },
                  cwdKey,
                );
              } catch (err) {
                const reason = `Preflight check failed: ${(err as Error).message || 'Unknown error'}`;
                const retryJob = this.findJob(liveJob.id);
                if (
                  !retryJob ||
                  retryJob.status !== 'waiting_quota' ||
                  retryJob.trigger.kind !== 'quota_paced' ||
                  this.activeJobs.has(retryJob.id)
                ) {
                  continue;
                }
                const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
                const deferredDecision: QuotaPacedDecision = {
                  ...decision,
                  shouldRun: false,
                  reason,
                  nextWakeupAt: wakeupIso,
                  nextWakeupReason: 'poll_fallback',
                };
                retryJob.quotaStatus = buildQuotaStatusFromDecision(deferredDecision, nowIso);
                retryJob.nextRunAt = wakeupIso;
                retryJob.updatedAt = nowIso;
                stateChanged = true;
                minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
                this.broadcast({ type: 'job_updated', job: cloneJob(retryJob) });
                continue;
              } finally {
                this.preflightInFlightJobs.delete(liveJob.id);
                if (cwdKey) this.preflightInFlightCwds.delete(cwdKey);
              }

              // Re-check live job state and locks after awaiting preflight.
              const postJob = this.findJob(liveJob.id);
              if (
                !postJob ||
                postJob.status !== 'waiting_quota' ||
                postJob.trigger.kind !== 'quota_paced' ||
                this.activeJobs.has(postJob.id)
              ) {
                continue;
              }
              this.applyPreflightApproval(postJob, preflightResult);
              if (!preflightResult.ok) {
                const delayMs = Math.max(
                  0,
                  preflightResult.nextWakeupMs ?? QUOTA_PACED_CONCURRENCY_WAIT_MS,
                );
                const wakeupIso = new Date(nowMs + delayMs).toISOString();
                const deferredDecision: QuotaPacedDecision = {
                  ...decision,
                  shouldRun: false,
                  reason: preflightResult.reason,
                  nextWakeupAt: wakeupIso,
                  nextWakeupReason: 'poll_fallback',
                };
                postJob.quotaStatus = withSkippedIssues(
                  buildQuotaStatusFromDecision(deferredDecision, nowIso),
                  preflightResult,
                );
                postJob.nextRunAt = wakeupIso;
                postJob.updatedAt = nowIso;
                stateChanged = true;
                minDelayMs = Math.min(minDelayMs, delayMs);
                this.broadcast({ type: 'job_updated', job: cloneJob(postJob) });
                continue;
              }

              const postConc = this.getQuotaPacedConcurrency(postJob.id);
              const postCwdKey =
                postJob.action.kind === 'new_session'
                  ? normalizeCwdKey(postJob.action.cwd)
                  : undefined;
              const postPreflightBusy =
                this.preflightInFlightJobs.has(postJob.id) ||
                (postCwdKey !== undefined && this.preflightInFlightCwds.has(postCwdKey));
              const postIssueInFlight =
                preflightResult.issueNumber !== undefined &&
                this.getInFlightIssueNumbers(postCwdKey, preflightResult.issueRepo).has(
                  preflightResult.issueNumber,
                );
              const postBucketLimit = isAgyBucket(decision.selectedBucket)
                ? 1
                : (postJob.trigger.buckets.find((b) => b.bucket === decision.selectedBucket)
                    ?.maxConcurrent ?? 1);
              const lockConflict =
                (postCwdKey !== undefined && postConc.activeCwds.has(postCwdKey)) ||
                postPreflightBusy ||
                postIssueInFlight ||
                (postConc.bucketCounts.get(decision.selectedBucket) ?? 0) >= postBucketLimit ||
                (isAgyBucket(decision.selectedBucket) && postConc.agyBusy) ||
                postConc.globalActiveRuns >=
                  (postJob.trigger.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL);
              if (lockConflict) {
                const wakeupIso = new Date(nowMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString();
                const deferredDecision: QuotaPacedDecision = {
                  ...decision,
                  shouldRun: false,
                  reason: 'Concurrency lock acquired while running preflight check',
                  nextWakeupAt: wakeupIso,
                  nextWakeupReason: 'concurrency_wait',
                };
                postJob.quotaStatus = buildQuotaStatusFromDecision(deferredDecision, nowIso);
                postJob.nextRunAt = wakeupIso;
                postJob.updatedAt = nowIso;
                stateChanged = true;
                minDelayMs = Math.min(minDelayMs, QUOTA_PACED_CONCURRENCY_WAIT_MS);
                this.broadcast({ type: 'job_updated', job: cloneJob(postJob) });
                continue;
              }
              if (this.isUncheckedIssueRun(postJob.action, preflightResult)) continue;
              preflightOk = preflightResult;
            }

            // Launch immediately so subsequent jobs observe the live repo/bucket/agy/global locks.
            const launchTarget = this.findJob(liveJob.id);
            if (
              !launchTarget ||
              launchTarget.status !== 'waiting_quota' ||
              launchTarget.trigger.kind !== 'quota_paced' ||
              this.activeJobs.has(launchTarget.id)
            ) {
              continue;
            }
            launchTarget.quotaStatus = buildQuotaStatusFromDecision(decision, nowIso);
            launchTarget.nextRunAt = undefined;
            launchTarget.updatedAt = nowIso;
            stateChanged = false;
            this.launchRun(launchTarget.id, 'quota_paced', true, decision, preflightOk);
          } else {
            liveJob.quotaStatus = buildQuotaStatusFromDecision(decision, nowIso);
            liveJob.nextRunAt = decision.nextWakeupAt;
            liveJob.updatedAt = nowIso;
            stateChanged = true;
            if (decision.nextWakeupAt) {
              const targetMs = Date.parse(decision.nextWakeupAt);
              if (Number.isFinite(targetMs)) {
                minDelayMs = Math.min(minDelayMs, Math.max(0, targetMs - nowMs));
              }
            }
            this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
          }
          continue;
        }

        const evaluation = evaluateQuotaReady(quota, liveJob.trigger, nowMs);
        const decision = this.evaluateQuotaWaitPolicy(liveJob, liveJob.trigger, evaluation, nowMs);

        if (decision.shouldFire) {
          liveJob.quotaStatus = {
            ...(evaluation.remainingFiveHourPct !== undefined
              ? { remainingFiveHourPct: evaluation.remainingFiveHourPct }
              : {}),
            ...(evaluation.remainingWeeklyPct !== undefined
              ? { remainingWeeklyPct: evaluation.remainingWeeklyPct }
              : {}),
            ...(evaluation.resetsAt ? { resetsAt: evaluation.resetsAt } : {}),
            checkedAt: nowIso,
            reason: 'Quota ready — starting run',
            note: 'Quota ready — starting run',
          };
          liveJob.updatedAt = nowIso;
          stateChanged = true;
          this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
          toFireQuotaReady.push({ jobId: liveJob.id, triggerReason: 'quota_ready' });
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
            checkedAt: nowIso,
            reason: decision.note,
            note: decision.note,
          };
          liveJob.quotaStatus = nextStatus;
          liveJob.updatedAt = nowIso;
          stateChanged = true;
          this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
        }
      }

      if (stateChanged) {
        this.persist();
      }

      for (const entry of toFireQuotaReady) {
        this.scheduleTrackedLaunchIfNoConflict(entry.jobId, entry.triggerReason);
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
    if (
      !this.validateCwd ||
      (action.kind !== 'new_session' && action.kind !== 'shell' && action.kind !== 'orch')
    ) {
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
      this.scheduleTrackedLaunchIfNoConflict(current.id, current.trigger.kind);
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
      (j) => j.status === 'waiting_quota' && isQuotaTrigger(j.trigger),
    );
  }

  private getInFlightIssueNumbers(cwdKey?: string, repoKey?: string | null): Set<number> {
    const out = new Set<number>();
    if (!cwdKey) return out;
    for (const run of this.activeQuotaPacedRuns.values()) {
      if (run.cwd === cwdKey && run.issueNumber !== undefined && !isOtherRepo(run.issueRepo, repoKey)) {
        out.add(run.issueNumber);
      }
    }
    return out;
  }

  private rememberHandledPr(run: ScheduleRun): void {
    if (run.status !== 'completed' || run.itemKind !== 'pr' || !run.issueRepo) return;
    const record = (this.state.handledPrs ??= Object.create(null) as Record<string, HandledPr>);
    recordHandledPr(record, `${run.issueRepo}#${run.issueNumber}`, run.prHeadSha);
  }

  private hasRunningIssueRun(cwdKey: string, repoKey: string | null, issueNumber: number): boolean {
    if (this.getInFlightIssueNumbers(cwdKey, repoKey).has(issueNumber)) return true;
    for (const job of this.state.jobs) {
      if (job.action.kind !== 'new_session' || !job.action.cwd) continue;
      if (normalizeCwdKey(job.action.cwd) !== cwdKey) continue;
      for (const run of this.state.runs[job.id] ?? []) {
        const runRepo = run.issueRepo ?? job.action.issueWorker?.repo?.toLowerCase();
        if (run.status === 'running' && run.issueNumber === issueNumber && !isOtherRepo(runRepo, repoKey)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Computes all active and historical runs currently holding issues for `cwdKey`.
   * A completed run only means its turn ended: the agent may be waiting for an answer, or have
   * stopped before opening a PR, so it holds its issue as long as its worktree exists. A failed
   * or cancelled run may be retried, unless its worktree has unpublished work. Worktrees are
   * checked on disk because sessions do not survive idle pruning or a daemon restart.
   */
  private async collectHoldingRuns(
    cwdKey: string,
    repoKey: string | null,
    checkCompletedUnpublished: boolean,
  ): Promise<Map<number, HoldingRunRecord[]>> {
    const groups = new Map<number, HoldingRunRecord[]>();
    const addRecord = (rec: HoldingRunRecord) => {
      rec.itemKind ??= this.state.runs[rec.jobId]?.find((r) => r.id === rec.runId)?.itemKind;
      const list = groups.get(rec.issueNumber);
      if (list) list.push(rec);
      else groups.set(rec.issueNumber, [rec]);
    };

    // Old runs have no recorded repo: use their job's. Resolved up front so the scan stays atomic.
    const jobRepos = new Map<string, string | null>();
    await Promise.all(
      this.state.jobs.map(async (job) => {
        if (job.action.kind !== 'new_session' || !job.action.cwd) return;
        if (normalizeCwdKey(job.action.cwd) !== cwdKey) return;
        if (!this.state.runs[job.id]?.some((r) => r.issueNumber !== undefined && !r.issueRepo)) return;
        jobRepos.set(job.id, await this.resolveIssueRepoKey(job.action));
      }),
    );

    const activeRunIds = new Set<string>();
    for (const active of this.activeQuotaPacedRuns.values()) {
      if (active.cwd !== cwdKey || active.issueNumber === undefined) continue;
      if (isOtherRepo(active.issueRepo, repoKey)) continue;
      const job = this.findJob(active.jobId);
      const run = this.state.runs[active.jobId]?.find((r) => r.id === active.runId);
      activeRunIds.add(active.runId);
      addRecord({
        repo: active.issueRepo,
        itemKind: active.itemKind,
        issueNumber: active.issueNumber,
        issueTitle: active.issueTitle ?? run?.issueTitle,
        runId: active.runId,
        jobId: active.jobId,
        jobName: job?.name ?? active.jobId,
        sessionId: active.sessionId ?? run?.sessionId,
        runStatus: run?.status ?? 'running',
        startedAt: active.startedAtMs,
        reason: 'in_progress',
        hasUnpublishedWork: false,
        releasable: false,
        worktreePath: run?.worktreePath,
      });
    }

    const unpublishedChecks = new Map<string, Promise<boolean>>();
    const checkUnpublished = (worktreePath: string): Promise<boolean> => {
      let pending = unpublishedChecks.get(worktreePath);
      if (!pending) {
        pending = this.hasUnpublishedWork(worktreePath);
        unpublishedChecks.set(worktreePath, pending);
      }
      return pending;
    };

    const pendingTasks: Promise<void>[] = [];
    for (const job of [...this.state.jobs]) {
      if (job.action.kind !== 'new_session' || !job.action.cwd) continue;
      if (normalizeCwdKey(job.action.cwd) !== cwdKey) continue;
      for (const run of this.state.runs[job.id] ?? []) {
        const { issueNumber, worktreePath } = run;
        if (issueNumber === undefined || activeRunIds.has(run.id)) continue;
        const repo = run.issueRepo ?? jobRepos.get(job.id) ?? undefined;
        if (isOtherRepo(repo, repoKey)) continue;
        const startedAt = parseTimestampMs(run.triggeredAt) ?? 0;
        if (run.status === 'running') {
          activeRunIds.add(run.id);
          addRecord({
            repo,
            issueNumber,
            issueTitle: run.issueTitle,
            runId: run.id,
            jobId: job.id,
            jobName: job.name,
            sessionId: run.sessionId,
            runStatus: run.status,
            startedAt,
            reason: 'in_progress',
            hasUnpublishedWork: false,
            releasable: false,
            worktreePath,
          });
          continue;
        }
        if (run.releasedAt != null) continue;
        const finishedAt = parseTimestampMs(run.completedAt);

        if (!worktreePath) {
          // Without a worktree only a live chat tells that the work may go on.
          if (
            run.status === 'completed' &&
            run.sessionId &&
            Boolean(this.sessionManager?.getSessionCwd?.(run.sessionId))
          ) {
            addRecord({
              repo,
              issueNumber,
              issueTitle: run.issueTitle,
              runId: run.id,
              jobId: job.id,
              jobName: job.name,
              sessionId: run.sessionId,
              runStatus: run.status,
              startedAt,
              finishedAt,
              reason: 'live_chat',
              hasUnpublishedWork: false,
              releasable: true,
              runRef: run,
            });
          }
        } else if (fs.existsSync(worktreePath)) {
          if (run.status === 'completed') {
            if (checkCompletedUnpublished) {
              pendingTasks.push(
                checkUnpublished(worktreePath).then((dirty) => {
                  addRecord({
                    repo,
                    issueNumber,
                    issueTitle: run.issueTitle,
                    runId: run.id,
                    jobId: job.id,
                    jobName: job.name,
                    sessionId: run.sessionId,
                    runStatus: run.status,
                    startedAt,
                    finishedAt,
                    reason: 'completed_worktree',
                    hasUnpublishedWork: dirty,
                    releasable: true,
                    worktreePath,
                    runRef: run,
                  });
                }),
              );
            } else {
              addRecord({
                repo,
                issueNumber,
                issueTitle: run.issueTitle,
                runId: run.id,
                jobId: job.id,
                jobName: job.name,
                sessionId: run.sessionId,
                runStatus: run.status,
                startedAt,
                finishedAt,
                reason: 'completed_worktree',
                hasUnpublishedWork: false,
                releasable: true,
                worktreePath,
                runRef: run,
              });
            }
          } else {
            pendingTasks.push(
              checkUnpublished(worktreePath).then((dirty) => {
                if (dirty) {
                  addRecord({
                    repo,
                    issueNumber,
                    issueTitle: run.issueTitle,
                    runId: run.id,
                    jobId: job.id,
                    jobName: job.name,
                    sessionId: run.sessionId,
                    runStatus: run.status,
                    startedAt,
                    finishedAt,
                    reason: 'unpublished_work',
                    hasUnpublishedWork: true,
                    releasable: true,
                    worktreePath,
                    runRef: run,
                  });
                }
              }),
            );
          }
        }
      }
    }

    await Promise.all(pendingTasks);
    return groups;
  }

  /**
   * Issues a new run must not pick: those of active runs, plus those an earlier run still holds.
   */
  private async getTakenIssueNumbers(
    action: ScheduleAction,
    repoKey: string | null,
    cwdKey?: string,
  ): Promise<Set<number>> {
    if (!cwdKey) return new Set();
    if (!isIssueWorkerEnabled(action)) {
      return this.getInFlightIssueNumbers(cwdKey);
    }
    const groups = await this.collectHoldingRuns(cwdKey, repoKey, false);
    return new Set(groups.keys());
  }

  private getQuotaPacedConcurrency(excludeJobId?: string): {
    bucketCounts: Map<QuotaBucketId, number>;
    agyBusy: boolean;
    globalActiveRuns: number;
    activeCwds: Set<string>;
  } {
    const bucketCounts = new Map<QuotaBucketId, number>();
    const activeCwds = new Set<string>();
    let agyBusy = this.sessionManager?.hasRunningAgent?.('agy') ?? false;
    let globalActiveRuns = 0;

    for (const run of this.activeQuotaPacedRuns.values()) {
      if (excludeJobId && run.jobId === excludeJobId) continue;
      globalActiveRuns += 1;
      bucketCounts.set(run.bucket, (bucketCounts.get(run.bucket) ?? 0) + 1);
      if (isAgyBucket(run.bucket)) {
        agyBusy = true;
      }
      if (run.cwd) {
        activeCwds.add(run.cwd);
      }
    }

    const activeOrchMap = this.state.activeOrchRuns;
    if (activeOrchMap) {
      for (const rec of Object.values(activeOrchMap)) {
        if (excludeJobId && rec.jobId === excludeJobId) continue;
        activeCwds.add(normalizeCwdKey(rec.cwd));
        if (rec.selectedBucket) {
          globalActiveRuns += 1;
          bucketCounts.set(rec.selectedBucket, (bucketCounts.get(rec.selectedBucket) ?? 0) + 1);
          if (isAgyBucket(rec.selectedBucket)) {
            agyBusy = true;
          }
        }
      }
    }

    for (const [runId, pending] of this.pendingOrchRuns.entries()) {
      if (activeOrchMap?.[runId]) continue;
      if (excludeJobId && pending.jobId === excludeJobId) continue;
      activeCwds.add(pending.cwd);
      if (pending.selectedBucket) {
        globalActiveRuns += 1;
        bucketCounts.set(pending.selectedBucket, (bucketCounts.get(pending.selectedBucket) ?? 0) + 1);
        if (isAgyBucket(pending.selectedBucket)) {
          agyBusy = true;
        }
      }
    }

    return { bucketCounts, agyBusy, globalActiveRuns, activeCwds };
  }

  private resolveManualQuotaPacedDecision(
    job: ScheduleJob,
    trigger: QuotaPacedTrigger,
  ): QuotaPacedDecision {
    const nowMs = this.now();
    const cwdKey =
      job.action.kind === 'new_session' || job.action.kind === 'orch'
        ? normalizeCwdKey(job.action.cwd)
        : undefined;
    const conc = this.getQuotaPacedConcurrency(job.id);
    if (cwdKey && conc.activeCwds.has(cwdKey)) {
      throw new ScheduleBusyError(job.id);
    }

    const busyBuckets = new Set<QuotaBucketId>();
    for (const cfg of trigger.buckets) {
      const activeCount = conc.bucketCounts.get(cfg.bucket) ?? 0;
      const limit = isAgyBucket(cfg.bucket) ? 1 : (cfg.maxConcurrent ?? 1);
      if (activeCount >= limit) {
        busyBuckets.add(cfg.bucket);
      }
    }

    const newSessionModel =
      job.action.kind === 'new_session' ? { actionModel: job.action.model } : undefined;
    const modelIssueFor = (cfg: QuotaPacedBucketConfig): string | null =>
      newSessionModel
        ? getBucketModelIssue(cfg.bucket, cfg.model ?? newSessionModel.actionModel)
        : null;

    if (this.lastQuotaSnapshot) {
      const planned = evaluateQuotaPacedPlan(trigger, this.lastQuotaSnapshot, {
        nowMs,
        busyBuckets,
        agyBusy: conc.agyBusy,
        globalActiveRuns: conc.globalActiveRuns,
        ...(newSessionModel ? { newSessionModel } : {}),
      });
      if (planned.shouldRun && planned.selectedBucket) {
        return planned;
      }
    }

    const fallbackBucket = trigger.buckets.find(
      (cfg) =>
        cfg.enabled !== false &&
        !modelIssueFor(cfg) &&
        !busyBuckets.has(cfg.bucket) &&
        !(isAgyBucket(cfg.bucket) && conc.agyBusy),
    );
    if (!fallbackBucket) {
      const enabled = trigger.buckets.filter((cfg) => cfg.enabled !== false);
      const modelIssues = enabled.map(modelIssueFor).filter((issue) => issue !== null);
      if (enabled.length > 0 && modelIssues.length === enabled.length) {
        throw new ScheduleValidationError(modelIssues[0]);
      }
      throw new ScheduleBusyError(job.id);
    }

    const resolved = resolveActiveTimeWindow(trigger.windows, trigger.timezone, nowMs);
    const computedMaxDurationMs = Math.min(
      trigger.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
      resolved.activeWindow?.maxDurationMs ?? Infinity,
    );
    return {
      shouldRun: true,
      selectedBucket: fallbackBucket.bucket,
      ...(fallbackBucket.model !== undefined ? { selectedModel: fallbackBucket.model } : {}),
      ...(fallbackBucket.effort !== undefined ? { selectedEffort: fallbackBucket.effort } : {}),
      reason: 'Manual run triggered',
      ...(resolved.activeWindow?.name !== undefined
        ? { activeWindowName: resolved.activeWindow.name }
        : {}),
      computedMaxDurationMs,
      candidates: trigger.buckets.map((cfg) => ({
        bucket: cfg.bucket,
        eligible: cfg.bucket === fallbackBucket.bucket,
        reason:
          cfg.bucket === fallbackBucket.bucket
            ? 'Selected for manual run'
            : cfg.enabled === false
              ? 'Bucket disabled'
              : modelIssueFor(cfg)
                ? modelIssueFor(cfg)!
                : busyBuckets.has(cfg.bucket)
                ? 'Bucket already running'
                : isAgyBucket(cfg.bucket) && conc.agyBusy
                  ? 'Another agy run is already active'
                  : 'Not selected',
      })),
    };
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
    quotaPacedDecision?: QuotaPacedDecision,
    preflightResult?: QuotaPacedPreflightOkResult,
  ): ScheduleRun | null {
    const job = this.findJob(jobId);
    if (!job || this.activeJobs.has(jobId)) return null;

    this.activeJobs.add(jobId);
    this.clearPendingExternalApproval(job);
    const previousStatus: ScheduleJobStatus = job.status;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const isManual = triggerReason === 'manual';
    const isQuotaPacedNewSession =
      job.trigger.kind === 'quota_paced' &&
      job.action.kind === 'new_session' &&
      Boolean(quotaPacedDecision?.selectedBucket);

    const run: ScheduleRun = {
      id: crypto.randomUUID(),
      jobId: job.id,
      status: 'running',
      triggeredAt: nowIso,
      triggerReason,
      ...(quotaPacedDecision?.selectedBucket
        ? {
            selectedBucket: quotaPacedDecision.selectedBucket,
            ...(quotaPacedDecision.computedMaxDurationMs !== undefined
              ? { computedMaxDurationMs: quotaPacedDecision.computedMaxDurationMs }
              : {}),
            decisionSummary: formatDecisionSummary(
              quotaPacedDecision,
              isManual,
              preflightResult?.issueNumber,
              preflightResult?.itemKind,
            ),
            decision: structuredClone(quotaPacedDecision),
          }
        : {}),
      ...(preflightResult?.issueNumber !== undefined
        ? { issueNumber: preflightResult.issueNumber }
        : {}),
      ...(preflightResult?.issueTitle !== undefined
        ? { issueTitle: preflightResult.issueTitle }
        : {}),
      ...(preflightResult?.issueNumber !== undefined && preflightResult.issueRepo
        ? { issueRepo: preflightResult.issueRepo }
        : {}),
      ...(preflightResult?.itemKind ? { itemKind: preflightResult.itemKind } : {}),
      ...(preflightResult?.prHeadSha ? { prHeadSha: preflightResult.prHeadSha } : {}),
    };
    // Work was found, so the last list of skipped issues is stale.
    delete job.quotaStatus?.skippedIssues;

    let activeQuotaPaced: ActiveQuotaPacedRun | undefined;
    if (isQuotaPacedNewSession && quotaPacedDecision?.selectedBucket && job.action.kind === 'new_session') {
      activeQuotaPaced = {
        jobId: job.id,
        runId: run.id,
        bucket: quotaPacedDecision.selectedBucket,
        cwd: normalizeCwdKey(job.action.cwd),
        ...(preflightResult?.issueNumber !== undefined
          ? { issueNumber: preflightResult.issueNumber }
          : {}),
        ...(preflightResult?.issueTitle !== undefined
          ? { issueTitle: preflightResult.issueTitle }
          : {}),
        ...(run.issueRepo ? { issueRepo: run.issueRepo } : {}),
        ...(run.itemKind === 'pr' ? { itemKind: run.itemKind } : {}),
        startedAtMs: nowMs,
        computedMaxDurationMs: quotaPacedDecision.computedMaxDurationMs,
        previousStatus,
        triggeredBySchedule,
        wrapUpSent: false,
        wrapUpPendingDispatch: false,
        settled: false,
      };
      this.activeQuotaPacedRuns.set(run.id, activeQuotaPaced);
    }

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

    const isOrch = job.action.kind === 'orch';
    if (job.action.kind === 'orch') {
      this.pendingOrchRuns.set(run.id, {
        jobId: job.id,
        cwd: normalizeCwdKey(job.action.cwd),
        ...(quotaPacedDecision?.selectedBucket
          ? { selectedBucket: quotaPacedDecision.selectedBucket }
          : {}),
      });
    }
    const promise = (
      activeQuotaPaced && quotaPacedDecision && job.trigger.kind === 'quota_paced'
        ? this.executeQuotaPacedRun(job, run, activeQuotaPaced, quotaPacedDecision, preflightResult)
        : isOrch
          ? this.executeOrchRun(job, run, previousStatus, triggeredBySchedule)
          : this.executeRunBody(job, run, previousStatus, triggeredBySchedule)
    ).finally(() => {
      if (!activeQuotaPaced && !isOrch) {
        this.activeJobs.delete(jobId);
      }
      this.activePromises.delete(promise);
    });
    this.activePromises.add(promise);
    return run;
  }

  private async executeQuotaPacedRun(
    job: ScheduleJob,
    run: ScheduleRun,
    active: ActiveQuotaPacedRun,
    decision: QuotaPacedDecision,
    preflightResult?: QuotaPacedPreflightOkResult,
  ): Promise<void> {
    if (job.action.kind !== 'new_session' || !decision.selectedBucket) {
      this.finalizeActiveQuotaPacedRun(active, run, job, 'failed', 'Invalid quota_paced action');
      return;
    }
    if (!this.sessionManager) {
      this.finalizeActiveQuotaPacedRun(active, run, job, 'failed', 'SessionManager is unavailable');
      return;
    }

    const action = job.action;
    const trigger = job.trigger as QuotaPacedTrigger;
    const agent = bucketToAgent(decision.selectedBucket);
    const model = decision.selectedModel ?? action.model;
    const effort = (decision.selectedEffort ?? action.effort) as EffortLevel | undefined;

    // Register hooks before sendMessage so immediate completions cannot be missed.
    if (typeof this.sessionManager.addEventHook === 'function') {
      active.unsubEvent = this.sessionManager.addEventHook((ctx, ev) => {
        if (active.settled || !active.sessionId || ctx.sessionId !== active.sessionId) return;
        if (ev.type === 'status_change' && ev.status === 'running') {
          active.wrapUpPendingDispatch = false;
          this.clearSettleTimer(active);
          return;
        }
        if (ev.type === 'turn_complete') {
          if (active.wrapUpPendingDispatch) return;
          this.completeQuotaPacedRunWhenSettled(active, run, job);
          return;
        }
        if (ev.type === 'handoff_completed') {
          this.followQuotaPacedHandoff(active, run, job, trigger, ev.newSessionId);
          return;
        }
        if (ev.type === 'turn_interrupted') {
          this.finalizeActiveQuotaPacedRun(active, run, job, 'failed', 'Session turn interrupted');
          return;
        }
        if (ev.type === 'status_change' && ev.status === 'idle') {
          this.finalizeActiveQuotaPacedRun(
            active,
            run,
            job,
            'failed',
            'The session ended before the run finished',
          );
        }
      });
    }
    if (typeof this.sessionManager.addSessionRemovedHook === 'function') {
      active.unsubRemoved = this.sessionManager.addSessionRemovedHook((removedId) => {
        if (active.settled || !active.sessionId || removedId !== active.sessionId) return;
        this.finalizeActiveQuotaPacedRun(active, run, job, 'failed', 'Session removed while running');
      });
    }

    try {
      const effectiveWorktree = preflightResult?.worktree ?? action.worktree;
      const gated = action.requireApprovalForExternalGithub === true;
      let effectivePrompt = preflightResult?.prompt ?? action.prompt;
      if (gated && !preflightResult?.guardrailApplied) {
        effectivePrompt = await this.withGithubGuardrail(effectivePrompt, action.cwd);
        if (active.settled) return;
      }
      const created = await this.sessionManager.createSession({
        agent,
        cwd: action.cwd,
        permissionMode: action.permissionMode ?? 'auto',
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(action.safeMode !== undefined ? { safeMode: action.safeMode } : {}),
        ...(effectiveWorktree !== undefined ? { worktree: effectiveWorktree } : {}),
        ...(action.browserTools !== undefined ? { browserTools: action.browserTools } : {}),
        ...(action.disableSkills !== undefined ? { disableSkills: action.disableSkills } : {}),
        ...(action.billingMode ? { billingMode: action.billingMode } : {}),
        ...(gated ? { requireApprovalForExternalGithub: true } : {}),
      });
      if (active.settled) {
        return;
      }
      run.sessionId = created.sessionId;
      if (created.worktreePath) run.worktreePath = created.worktreePath;
      active.sessionId = created.sessionId;
      this.persist();
      this.broadcast({ type: 'run_updated', run: cloneRun(run) });

      this.sessionManager.sendMessage(created.sessionId, effectivePrompt, undefined, 'scheduler');
      if (active.settled) {
        return;
      }

      // If the sessionManager doesn't expose event hooks (e.g. minimal test mocks), finalize now.
      if (!active.unsubEvent) {
        this.finalizeActiveQuotaPacedRun(active, run, job, 'completed');
        return;
      }

      this.armQuotaPacedWrapUp(active, run, job, trigger);
    } catch (err) {
      if (!active.settled) {
        this.finalizeActiveQuotaPacedRun(
          active,
          run,
          job,
          'failed',
          (err as Error).message || 'Scheduled action failed',
        );
      }
    }
  }

  private armQuotaPacedWrapUp(
    active: ActiveQuotaPacedRun,
    run: ScheduleRun,
    job: ScheduleJob,
    trigger: QuotaPacedTrigger,
  ): void {
    clearTimeout(active.wrapUpTimer);
    active.wrapUpTimer = undefined;
    const maxDurationMs = active.computedMaxDurationMs;
    if (maxDurationMs === undefined || !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || !this.started) return;
    const wrapUpTimer = setTimeout(() => {
      active.wrapUpTimer = undefined;
      if (active.settled || !this.started || !active.sessionId) return;
      this.sendQuotaPacedWrapUp(active, run, job, trigger);
    }, Math.min(Math.round(maxDurationMs), MAX_TIMEOUT_MS));
    wrapUpTimer.unref?.();
    active.wrapUpTimer = wrapUpTimer;
  }

  /** A completed turn ends the run only once nothing will make the chat continue by itself. */
  private completeQuotaPacedRunWhenSettled(
    active: ActiveQuotaPacedRun,
    run: ScheduleRun,
    job: ScheduleJob,
  ): void {
    this.clearSettleTimer(active);
    let notBefore = 0;
    const check = () => {
      active.settleTimer = undefined;
      if (active.settled || !active.sessionId) return;
      const now = this.now();
      if (this.sessionManager?.hasPendingWork?.(active.sessionId)) notBefore = now + RUN_SETTLE_MS;
      if (now >= notBefore && !this.hasPendingFollowUp?.(active.sessionId)) {
        this.finalizeActiveQuotaPacedRun(active, run, job, 'completed');
        return;
      }
      active.settleTimer = setTimeout(check, RUN_SETTLE_POLL_MS);
      active.settleTimer.unref?.();
    };
    check();
  }

  private clearSettleTimer(active: ActiveQuotaPacedRun): void {
    clearTimeout(active.settleTimer);
    active.settleTimer = undefined;
  }

  /** True when a handoff of this chat stops everything still running in it. */
  stopsChatOnHandoff(sessionId: string): boolean {
    for (const active of this.activeQuotaPacedRuns.values()) {
      if (!active.settled && active.unsubEvent && active.sessionId === sessionId) return true;
    }
    return false;
  }

  /** The work goes on in a new chat: the run follows it, so its issue and repo stay taken. */
  private followQuotaPacedHandoff(
    active: ActiveQuotaPacedRun,
    run: ScheduleRun,
    job: ScheduleJob,
    trigger: QuotaPacedTrigger,
    newSessionId: string,
  ): void {
    const previousSessionId = active.sessionId;
    this.clearSettleTimer(active);
    active.sessionId = newSessionId;
    active.wrapUpPendingDispatch = false;
    run.sessionId = newSessionId;
    // The new chat gets its own time budget, unless the run was already told to wrap up.
    active.wrapUpDeferUntilMs = undefined;
    if (active.wrapUpSent) this.dispatchQuotaPacedWrapUp(active);
    else this.armQuotaPacedWrapUp(active, run, job, trigger);
    if (previousSessionId) {
      try {
        // Anything still running in the old chat would work next to the new one.
        // A long-running background task is not pending work, but it does keep the process from being retired.
        if (
          this.sessionManager?.hasPendingWork?.(previousSessionId) ||
          !this.sessionManager?.retireSessionProcess?.(previousSessionId, 'scheduled run handed off')
        ) {
          this.sessionManager?.cancelTurn?.(previousSessionId);
        }
      } catch (err) {
        console.warn('[scheduler] Failed to retire handed-off session process:', (err as Error).message);
      }
    }
    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });
  }

  private sendQuotaPacedWrapUp(
    active: ActiveQuotaPacedRun,
    run: ScheduleRun,
    job: ScheduleJob,
    trigger: QuotaPacedTrigger,
  ): void {
    if (active.settled || !active.sessionId || !this.sessionManager) return;
    const graceMs = Math.min(
      Math.max(0, Math.round(trigger.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS)),
      MAX_TIMEOUT_MS,
    );
    // A wrap-up turn on a chat that is handing off would run next to the new chat.
    if (this.hasPendingFollowUp?.(active.sessionId)) {
      active.wrapUpDeferUntilMs ??= this.now() + graceMs;
      if (this.now() < active.wrapUpDeferUntilMs) {
        active.wrapUpTimer = setTimeout(() => {
          active.wrapUpTimer = undefined;
          if (this.started) this.sendQuotaPacedWrapUp(active, run, job, trigger);
        }, RUN_SETTLE_POLL_MS);
        active.wrapUpTimer.unref?.();
        return;
      }
    }
    active.wrapUpSent = true;
    const nowIso = new Date(this.now()).toISOString();
    run.wrapUpSentAt = nowIso;
    this.dispatchQuotaPacedWrapUp(active);

    if (active.settled) return;

    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });

    const stopTimer = setTimeout(() => {
      active.stopTimer = undefined;
      if (active.settled || !this.started || !active.sessionId) return;
      const sessionId = active.sessionId;
      // A handoff still waiting for background tasks is dropped here: it is not unfinished work.
      this.abortHandoff?.(sessionId);
      // The last turn did complete: only background work is left, and it is stopped below.
      const turnCompleted = active.settleTimer !== undefined && !this.hasPendingFollowUp?.(sessionId);
      // Detach timers and hooks BEFORE cancelTurn so its synchronous idle event cannot pre-settle the run.
      this.detachActiveQuotaPacedListeners(active);
      this.stopQuotaPacedSession(sessionId);
      if (turnCompleted) {
        this.finalizeActiveQuotaPacedRun(active, run, job, 'completed');
        return;
      }
      this.finalizeActiveQuotaPacedRun(
        active,
        run,
        job,
        'failed',
        'Run exceeded time budget and grace period',
        true,
      );
    }, graceMs);
    stopTimer.unref?.();
    active.stopTimer = stopTimer;
  }

  private dispatchQuotaPacedWrapUp(active: ActiveQuotaPacedRun): void {
    if (!active.sessionId || !this.sessionManager) return;
    try {
      const res = this.sessionManager.queueOrSend(
        active.sessionId,
        QUOTA_PACED_WRAP_UP_PROMPT,
        undefined,
        'scheduler',
      );
      if (res && res.outcome === 'queued') {
        active.wrapUpPendingDispatch = true;
      }
    } catch (err) {
      console.warn('[scheduler] Failed to send quota_paced wrap-up message:', (err as Error).message);
    }
  }

  private stopQuotaPacedSession(sessionId: string): void {
    try {
      this.abortHandoff?.(sessionId);
      this.sessionManager?.cancelTurn?.(sessionId);
    } catch (err) {
      console.warn('[scheduler] Failed to stop quota_paced session:', (err as Error).message);
    }
  }

  private detachActiveQuotaPacedListeners(active: ActiveQuotaPacedRun): void {
    if (active.wrapUpTimer) {
      clearTimeout(active.wrapUpTimer);
      active.wrapUpTimer = undefined;
    }
    if (active.stopTimer) {
      clearTimeout(active.stopTimer);
      active.stopTimer = undefined;
    }
    this.clearSettleTimer(active);
    active.unsubEvent?.();
    active.unsubEvent = undefined;
    active.unsubRemoved?.();
    active.unsubRemoved = undefined;
  }

  private cleanupActiveQuotaPacedRun(active: ActiveQuotaPacedRun): void {
    active.settled = true;
    this.detachActiveQuotaPacedListeners(active);
  }

  private cancelActiveQuotaPacedForJob(jobId: string, reason: string): boolean {
    let released = false;
    const nowIso = new Date(this.now()).toISOString();
    for (const [runId, active] of this.activeQuotaPacedRuns.entries()) {
      if (active.jobId !== jobId) continue;
      const sessionId = active.sessionId;
      this.cleanupActiveQuotaPacedRun(active);
      if (sessionId) {
        this.stopQuotaPacedSession(sessionId);
      }
      this.activeQuotaPacedRuns.delete(runId);
      this.activeJobs.delete(jobId);
      released = true;
      const run = this.state.runs[jobId]?.find((r) => r.id === runId);
      if (run && run.status === 'running') {
        run.status = 'cancelled';
        run.completedAt = nowIso;
        run.error = reason;
        this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      }
    }
    return released;
  }

  private finalizeActiveQuotaPacedRun(
    active: ActiveQuotaPacedRun,
    run: ScheduleRun,
    jobSnapshot: ScheduleJob,
    status: 'completed' | 'failed' | 'cancelled',
    error?: string,
    timedOut?: boolean,
  ): void {
    if (active.settled) return;
    this.cleanupActiveQuotaPacedRun(active);
    this.activeQuotaPacedRuns.delete(active.runId);
    this.activeJobs.delete(active.jobId);

    if (active.sessionId) {
      try {
        this.sessionManager?.retireSessionProcess?.(active.sessionId, 'scheduled run finished');
      } catch (err) {
        console.warn('[scheduler] Failed to retire quota_paced session process:', (err as Error).message);
      }
    }

    const doneMs = this.now();
    const doneIso = new Date(doneMs).toISOString();
    run.status = status;
    run.completedAt = doneIso;
    if (error !== undefined) run.error = error;
    if (timedOut) run.timedOut = true;
    this.rememberHandledPr(run);

    const current = this.findJob(active.jobId);
    if (!current) {
      this.quotaPacedCooldownUntilMs.delete(active.jobId);
      this.quotaPacedShortRunStreak.delete(active.jobId);
      this.quotaPacedFailStreak.delete(active.jobId);
      this.persist();
      this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      this.emitNotification(
        jobSnapshot,
        run,
        status === 'failed' ? 'schedule_failed' : 'schedule_completed',
      );
      if (this.started) {
        this.ensureQuotaPollScheduled(true);
      }
      return;
    }

    current.lastError = status === 'failed' ? run.error : undefined;
    current.updatedAt = doneIso;

    const willWaitAgain =
      current.status !== 'paused' &&
      current.status !== 'cancelled' &&
      (active.triggeredBySchedule ||
        active.previousStatus === 'waiting_quota' ||
        active.previousStatus === 'running');

    let cooldownMs: number | undefined;
    let cooldownReason: string | undefined;

    if (!willWaitAgain) {
      this.quotaPacedCooldownUntilMs.delete(active.jobId);
    } else if (status === 'failed') {
      const streak = (this.quotaPacedFailStreak.get(active.jobId) ?? 0) + 1;
      this.quotaPacedFailStreak.set(active.jobId, streak);
      cooldownMs = Math.min(
        QUOTA_PACED_MAX_BACKOFF_MS,
        QUOTA_PACED_CONCURRENCY_WAIT_MS * 2 ** (streak - 1),
      );
      this.quotaPacedCooldownUntilMs.set(active.jobId, doneMs + cooldownMs);
      cooldownReason = run.error ?? 'Run failed; cooling down before retry';
    } else if (status === 'completed') {
      this.quotaPacedFailStreak.delete(active.jobId);
      const elapsedMs = Math.max(0, doneMs - active.startedAtMs);
      const reachedComputedCap =
        active.computedMaxDurationMs !== undefined &&
        active.computedMaxDurationMs < QUOTA_PACED_SHORT_RUN_THRESHOLD_MS &&
        elapsedMs >= active.computedMaxDurationMs;
      if (
        !active.wrapUpSent &&
        !reachedComputedCap &&
        elapsedMs < QUOTA_PACED_SHORT_RUN_THRESHOLD_MS
      ) {
        const streak = (this.quotaPacedShortRunStreak.get(active.jobId) ?? 0) + 1;
        this.quotaPacedShortRunStreak.set(active.jobId, streak);
        cooldownMs = Math.min(
          QUOTA_PACED_MAX_BACKOFF_MS,
          QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS * 2 ** (streak - 1),
        );
        cooldownReason = `Run completed quickly (${Math.round(elapsedMs / 1000)}s); backing off ${formatDurationCompact(cooldownMs)} before next run`;
      } else {
        this.quotaPacedShortRunStreak.delete(active.jobId);
        cooldownMs = QUOTA_PACED_COMPLETED_COOLDOWN_MS;
        cooldownReason = `Run completed; cooling down ${formatDurationCompact(cooldownMs)} before next run`;
      }
      this.quotaPacedCooldownUntilMs.set(active.jobId, doneMs + cooldownMs);
    } else {
      this.quotaPacedCooldownUntilMs.delete(active.jobId);
    }

    if (current.status === 'paused' || current.status === 'cancelled') {
      // Respect pause/cancel requested mid-run.
    } else if (!willWaitAgain) {
      current.status = active.previousStatus;
      current.nextRunAt = undefined;
    } else {
      current.status = 'waiting_quota';
      if (cooldownMs !== undefined && cooldownReason !== undefined) {
        const cooldownIso = new Date(doneMs + cooldownMs).toISOString();
        current.nextRunAt = cooldownIso;
        current.quotaStatus = {
          ...(current.quotaStatus ?? {}),
          nextCheckAt: cooldownIso,
          checkedAt: doneIso,
          reason: cooldownReason,
          note: cooldownReason,
        };
      } else {
        current.nextRunAt = undefined;
      }
    }

    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });
    this.broadcast({ type: 'job_updated', job: cloneJob(current) });
    this.emitNotification(
      current,
      run,
      status === 'failed' ? 'schedule_failed' : 'schedule_completed',
    );

    if (this.started) {
      this.ensureQuotaPollScheduled(true);
    }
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
        const gated = action.requireApprovalForExternalGithub === true;
        const prompt = gated ? await this.withGithubGuardrail(action.prompt, action.cwd) : action.prompt;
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
          ...(gated ? { requireApprovalForExternalGithub: true } : {}),
        });
        run.sessionId = created.sessionId;
        this.sessionManager.sendMessage(created.sessionId, prompt, undefined, 'scheduler');
        run.status = 'completed';
      } else if (action.kind === 'follow_up') {
        if (!this.sessionManager) {
          throw new Error('SessionManager is unavailable');
        }
        run.sessionId = action.sessionId;
        let prompt = action.prompt;
        if (action.requireApprovalForExternalGithub) {
          if (!this.sessionManager.gateExternalGithub) {
            throw new Error('GitHub approval gate is unavailable');
          }
          this.sessionManager.gateExternalGithub(action.sessionId);
          const cwd = this.sessionManager.getSessionCwd?.(action.sessionId) ?? process.cwd();
          prompt = await this.withGithubGuardrail(prompt, cwd);
        }
        this.sessionManager.queueOrSend(action.sessionId, prompt, undefined, 'scheduler');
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
    this.finalizeStandardRun(job, run, previousStatus, triggeredBySchedule, doneMs, doneIso);
  }

  private finalizeStandardRun(
    job: ScheduleJob,
    run: ScheduleRun,
    previousStatus: ScheduleJobStatus,
    triggeredBySchedule: boolean,
    doneMs: number,
    doneIso: string,
  ): void {
    this.rememberHandledPr(run);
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
    } else if (current.trigger.kind === 'quota_paced') {
      current.status = 'waiting_quota';
      current.nextRunAt = undefined;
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

  private async executeOrchRun(
    job: ScheduleJob,
    run: ScheduleRun,
    previousStatus: ScheduleJobStatus,
    triggeredBySchedule: boolean,
  ): Promise<void> {
    if (job.action.kind !== 'orch') {
      this.pendingOrchRuns.delete(run.id);
      this.activeJobs.delete(job.id);
      return;
    }
    const isQuotaPaced = job.trigger.kind === 'quota_paced';
    let persistedRecord: ActiveOrchRunRecord | undefined;
    let activeRecord: ActiveOrchRunRecord | undefined;
    let launched = false;
    try {
      if (!this.started) {
        throw new Error('Cancelled: scheduler stopped');
      }
      const cwd = this.validateCwd ? await this.validateCwd(job.action.cwd) : job.action.cwd;
      const binary = resolveOrchBinary({ binary: this.orchBinary });
      const configCheck = await checkOrchRepoConfig(cwd, { gitRunner: this.orchGitRunner });
      if (!configCheck.ok) {
        throw new Error(configCheck.error);
      }
      if (!this.started) {
        throw new Error('Cancelled: scheduler stopped');
      }
      if (!this.findJob(job.id)) {
        this.pendingOrchRuns.delete(run.id);
        this.activeJobs.delete(job.id);
        return;
      }
      const maxIssues = job.action.maxIssues ?? DEFAULT_ORCH_MAX_ISSUES;
      const existingRunDirs = listOrchRunDirs(cwd);
      // Record startedAt AFTER preflight so slow git checks don't eat into the start timeout.
      const prepared = prepareOrchRunRecord({
        runId: run.id,
        jobId: job.id,
        cwd,
        maxIssues,
        stateRoot: this.orchStateRoot,
        useSystemdRun: this.orchUseSystemdRun,
        startedAt: new Date(this.now()).toISOString(),
        existingRunDirs,
        previousStatus,
        triggeredBySchedule,
        ...(isQuotaPaced ? { quotaPaced: true } : {}),
        ...(run.selectedBucket ? { selectedBucket: run.selectedBucket } : {}),
      });
      // Persist the active record BEFORE spawning so a crash right after spawn still reattaches.
      const map = (this.state.activeOrchRuns ??= Object.create(null) as Record<
        string,
        ActiveOrchRunRecord
      >);
      map[prepared.runId] = prepared;
      try {
        this.persist();
      } catch (persistErr) {
        delete map[prepared.runId];
        throw persistErr;
      }
      this.pendingOrchRuns.delete(run.id);
      persistedRecord = prepared;
      activeRecord = prepared;

      const { record, usedSystemd } = await launchPreparedOrchRun(prepared, {
        binary,
        runnerCommand: this.orchRunnerCommand,
        trySystemd: this.orchTrySystemd,
      });
      launched = true;
      activeRecord = record;
      if (!usedSystemd && prepared.unitName) {
        if (this.state.activeOrchRuns?.[record.runId]) {
          this.state.activeOrchRuns[record.runId] = record;
          try {
            this.persist();
          } catch (persistErr) {
            console.warn(
              `[scheduler] Failed to persist fallback orch record "${record.runId}":`,
              (persistErr as Error).message,
            );
          }
        }
      }
      if (!this.findJob(job.id)) {
        if (this.state.activeOrchRuns) {
          delete this.state.activeOrchRuns[record.runId];
          try {
            this.persist();
          } catch {
            // Job was already deleted; best-effort cleanup.
          }
        }
        this.activeJobs.delete(job.id);
        return;
      }
      if (this.started) {
        this.attachOrchWatcher(record, { immediate: false });
      } else {
        this.activeJobs.delete(job.id);
      }
    } catch (err) {
      this.pendingOrchRuns.delete(run.id);
      if (launched && activeRecord) {
        console.warn(
          `[scheduler] Post-launch error for orch run "${activeRecord.runId}"; keeping watcher active:`,
          (err as Error).message,
        );
        if (this.started && this.findJob(job.id)) {
          this.attachOrchWatcher(activeRecord, { immediate: false });
        } else {
          this.activeJobs.delete(job.id);
        }
        return;
      }
      this.activeJobs.delete(job.id);
      this.invalidateOrchWorkerConfigCache(job.action.cwd);
      if (persistedRecord) {
        if (this.state.activeOrchRuns) {
          delete this.state.activeOrchRuns[persistedRecord.runId];
        }
        cleanupOrchStateDir(persistedRecord.stateDir);
      } else if (this.state.activeOrchRuns) {
        delete this.state.activeOrchRuns[run.id];
      }
      run.status = 'failed';
      run.orchOutcome = 'error';
      run.orchItems = [];
      run.error = (err as Error).message || 'Failed to launch orch run';
      const doneMs = this.now();
      const doneIso = new Date(doneMs).toISOString();
      run.completedAt = doneIso;
      if (isQuotaPaced) {
        this.finalizeQuotaPacedOrchRun(
          job,
          run,
          previousStatus,
          triggeredBySchedule,
          doneMs,
          doneIso,
        );
      } else {
        this.finalizeStandardRun(job, run, previousStatus, triggeredBySchedule, doneMs, doneIso);
      }
    }
  }

  private attachOrchWatcher(
    record: ActiveOrchRunRecord,
    options: { immediate: boolean },
  ): void {
    if (this.activeOrchWatchers.has(record.runId)) return;
    const job = this.findJob(record.jobId);
    const watcher: ActiveOrchWatcher = {
      jobId: record.jobId,
      runId: record.runId,
      polling: false,
      stopped: false,
      previousStatus: record.previousStatus ?? (job?.trigger.kind === 'at' ? 'completed' : 'scheduled'),
      triggeredBySchedule: record.triggeredBySchedule ?? true,
    };
    this.activeOrchWatchers.set(record.runId, watcher);

    const scheduleNext = (): void => {
      if (watcher.stopped || !this.started) return;
      watcher.timer = setTimeout(() => {
        watcher.timer = undefined;
        runPoll();
      }, this.orchPollIntervalMs);
      watcher.timer.unref?.();
    };

    const runPoll = (): void => {
      if (watcher.stopped || !this.started || watcher.polling) return;
      watcher.polling = true;
      const promise = this.pollAndMaybeFinalizeOrchRun(record, watcher)
        .catch(() => false)
        .then((finished) => {
          watcher.polling = false;
          if (!finished && !watcher.stopped && this.started) {
            scheduleNext();
          }
        })
        .finally(() => {
          this.activePromises.delete(promise);
        });
      this.activePromises.add(promise);
    };

    if (options.immediate) {
      runPoll();
    } else {
      scheduleNext();
    }
  }

  private async pollAndMaybeFinalizeOrchRun(
    record: ActiveOrchRunRecord,
    watcher: ActiveOrchWatcher,
  ): Promise<boolean> {
    const result = await pollOrchRunStatus(record, {
      nowMs: this.now(),
      gitRunner: this.orchGitRunner,
    });
    if (watcher.stopped || !this.started) return true;
    if (!result.done) return false;

    watcher.stopped = true;
    if (watcher.timer) {
      clearTimeout(watcher.timer);
      watcher.timer = undefined;
    }
    this.activeOrchWatchers.delete(record.runId);
    this.pendingOrchRuns.delete(record.runId);
    this.activeJobs.delete(record.jobId);
    this.invalidateOrchWorkerConfigCache(record.cwd);
    if (this.state.activeOrchRuns) {
      delete this.state.activeOrchRuns[record.runId];
    }

    const doneMs = this.now();
    const doneIso = new Date(doneMs).toISOString();
    const runList = this.state.runs[record.jobId];
    const run = runList?.find((r) => r.id === record.runId);
    const job = this.findJob(record.jobId);

    if (!run) {
      this.persist();
      cleanupOrchStateDir(record.stateDir);
      return true;
    }

    run.status = result.runStatus;
    run.completedAt = doneIso;
    if (result.exitCode !== null) {
      run.exitCode = result.exitCode;
    }
    run.output = result.output;
    run.error = result.runStatus === 'failed' ? result.error : undefined;
    run.orchOutcome = result.orchOutcome;
    run.orchItems = result.orchItems;
    if (result.orchItems.length > 0 && result.orchItems[0].issueNumber > 0) {
      run.issueNumber = result.orchItems[0].issueNumber;
    }

    if (!job) {
      this.persist();
      cleanupOrchStateDir(record.stateDir);
      this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      return true;
    }

    if (record.quotaPaced || job.trigger.kind === 'quota_paced') {
      this.finalizeQuotaPacedOrchRun(
        job,
        run,
        watcher.previousStatus,
        watcher.triggeredBySchedule,
        doneMs,
        doneIso,
      );
    } else {
      this.finalizeStandardRun(
        job,
        run,
        watcher.previousStatus,
        watcher.triggeredBySchedule,
        doneMs,
        doneIso,
      );
    }
    cleanupOrchStateDir(record.stateDir);
    return true;
  }

  private finalizeQuotaPacedOrchRun(
    jobSnapshot: ScheduleJob,
    run: ScheduleRun,
    previousStatus: ScheduleJobStatus,
    triggeredBySchedule: boolean,
    doneMs: number,
    doneIso: string,
  ): void {
    const current = this.findJob(jobSnapshot.id);
    if (!current) {
      this.quotaPacedCooldownUntilMs.delete(jobSnapshot.id);
      this.quotaPacedShortRunStreak.delete(jobSnapshot.id);
      this.quotaPacedFailStreak.delete(jobSnapshot.id);
      this.persist();
      this.broadcast({ type: 'run_updated', run: cloneRun(run) });
      this.emitNotification(
        jobSnapshot,
        run,
        run.status === 'failed' ? 'schedule_failed' : 'schedule_completed',
      );
      if (this.started) {
        this.ensureQuotaPollScheduled(true);
      }
      return;
    }

    current.lastError = run.status === 'failed' ? run.error : undefined;
    current.updatedAt = doneIso;

    const willWaitAgain =
      current.status !== 'paused' &&
      current.status !== 'cancelled' &&
      (triggeredBySchedule ||
        previousStatus === 'waiting_quota' ||
        previousStatus === 'running');

    let cooldownMs: number | undefined;
    let cooldownReason: string | undefined;

    if (!willWaitAgain) {
      this.quotaPacedCooldownUntilMs.delete(current.id);
    } else if (run.orchOutcome === 'no_ready_issues') {
      this.quotaPacedFailStreak.delete(current.id);
      this.quotaPacedShortRunStreak.delete(current.id);
      cooldownMs = DEFAULT_NO_ISSUE_RETRY_MS;
      cooldownReason = `No ready issues found; retrying in ${formatDurationCompact(cooldownMs)}`;
      this.quotaPacedCooldownUntilMs.set(current.id, doneMs + cooldownMs);
    } else if (run.orchOutcome === 'deferred_locked') {
      this.quotaPacedFailStreak.delete(current.id);
      this.quotaPacedShortRunStreak.delete(current.id);
      cooldownMs = ORCH_LOCKED_RETRY_MS;
      cooldownReason = `Another orch run is active; retrying in ${formatDurationCompact(cooldownMs)}`;
      this.quotaPacedCooldownUntilMs.set(current.id, doneMs + cooldownMs);
    } else if (
      run.status === 'failed' ||
      run.orchOutcome === 'error' ||
      run.orchOutcome === 'review_error'
    ) {
      const streak = (this.quotaPacedFailStreak.get(current.id) ?? 0) + 1;
      this.quotaPacedFailStreak.set(current.id, streak);
      cooldownMs = Math.min(
        QUOTA_PACED_MAX_BACKOFF_MS,
        QUOTA_PACED_CONCURRENCY_WAIT_MS * 2 ** (streak - 1),
      );
      cooldownReason = run.error ?? 'orch run failed; cooling down before retry';
      this.quotaPacedCooldownUntilMs.set(current.id, doneMs + cooldownMs);
    } else {
      this.quotaPacedFailStreak.delete(current.id);
      this.quotaPacedShortRunStreak.delete(current.id);
      cooldownMs = QUOTA_PACED_COMPLETED_COOLDOWN_MS;
      cooldownReason = `orch run completed (${run.orchOutcome ?? 'done'}); cooling down ${formatDurationCompact(cooldownMs)} before next run`;
      this.quotaPacedCooldownUntilMs.set(current.id, doneMs + cooldownMs);
    }

    if (current.status === 'paused' || current.status === 'cancelled') {
      // Respect pause/cancel requested mid-run.
    } else if (!willWaitAgain) {
      current.status = previousStatus === 'running' ? 'completed' : previousStatus;
      current.nextRunAt = undefined;
    } else {
      current.status = 'waiting_quota';
      if (cooldownMs !== undefined && cooldownReason !== undefined) {
        const cooldownIso = new Date(doneMs + cooldownMs).toISOString();
        current.nextRunAt = cooldownIso;
        current.quotaStatus = {
          ...(current.quotaStatus ?? {}),
          nextCheckAt: cooldownIso,
          checkedAt: doneIso,
          reason: cooldownReason,
          note: cooldownReason,
        };
      } else {
        current.nextRunAt = undefined;
      }
    }

    this.persist();
    this.broadcast({ type: 'run_updated', run: cloneRun(run) });
    this.broadcast({ type: 'job_updated', job: cloneJob(current) });
    this.emitNotification(
      current,
      run,
      run.status === 'failed' ? 'schedule_failed' : 'schedule_completed',
    );

    if (this.started) {
      this.ensureQuotaPollScheduled(true);
    }
  }

  private async getCachedOrchWorkerConfig(
    cwd: string,
    nowMs: number,
  ): Promise<OrchWorkerConfigResult> {
    const key = canonicalizeCwdPath(cwd);
    if (this.orchConfigCacheTtlMs > 0) {
      const cached = this.orchWorkerConfigCache.get(key);
      if (cached && cached.expiresAtMs > nowMs) {
        return cached.value;
      }
    }
    const result = await resolveOrchWorkerConfig(cwd, { gitRunner: this.orchGitRunner });
    if (this.orchConfigCacheTtlMs > 0) {
      this.orchWorkerConfigCache.set(key, {
        value: result,
        expiresAtMs: nowMs + this.orchConfigCacheTtlMs,
      });
    }
    return result;
  }

  private invalidateOrchWorkerConfigCache(cwd?: string): void {
    if (!cwd) {
      this.orchWorkerConfigCache.clear();
      return;
    }
    this.orchWorkerConfigCache.delete(canonicalizeCwdPath(cwd));
  }

  private async launchScheduledJobIfNoConflict(jobId: string, reason: string): Promise<void> {
    await this.withMutationLock(async () => {
      if (!this.started) return;
      const job = this.findJob(jobId);
      if (!job || this.activeJobs.has(jobId)) return;
      if (job.status === 'paused' || job.status === 'cancelled') return;
      const conflictErr = await this.findSameRepoOverlapError(job.action, job.id);
      const liveJob = this.findJob(jobId);
      if (!this.started || !liveJob || this.activeJobs.has(jobId)) return;
      if (liveJob.status === 'paused' || liveJob.status === 'cancelled') return;
      if (conflictErr) {
        const nowIso = new Date(this.now()).toISOString();
        liveJob.lastError = conflictErr;
        liveJob.updatedAt = nowIso;
        this.persist();
        this.broadcast({ type: 'job_updated', job: cloneJob(liveJob) });
        if (liveJob.status === 'scheduled') {
          this.armJobTimer(liveJob);
        }
        return;
      }
      this.launchRun(liveJob.id, reason, true);
    });
  }

  private scheduleTrackedLaunchIfNoConflict(jobId: string, reason: string): void {
    const job = this.findJob(jobId);
    if (!job || this.activeJobs.has(jobId)) return;
    if (getAutonomousRepoKind(job.action) === null) {
      this.launchRun(jobId, reason, true);
      return;
    }
    const promise = this.launchScheduledJobIfNoConflict(jobId, reason).finally(() => {
      this.activePromises.delete(promise);
    });
    this.activePromises.add(promise);
  }

  private async withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.mutationInFlight) {
      await new Promise<void>((resolve) => {
        this.mutationQueue.push(resolve);
      });
    }
    this.mutationInFlight = true;
    try {
      return await fn();
    } finally {
      const next = this.mutationQueue.shift();
      if (next) {
        next();
      } else {
        this.mutationInFlight = false;
      }
    }
  }

  private async resolveRepoKeyForCwd(cwd: string): Promise<string | null> {
    const ref = this.customResolveRepo
      ? await this.customResolveRepo(cwd)
      : await getGitHubRepoForCwd(cwd, this.orchGitRunner);
    return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
  }

  private async resolveRepoKeyForAction(action: ScheduleAction): Promise<string | null> {
    if (action.kind === 'new_session' && action.issueWorker?.repo) {
      return action.issueWorker.repo.toLowerCase();
    }
    if (action.kind !== 'orch' && action.kind !== 'new_session') {
      return null;
    }
    return this.resolveRepoKeyForCwd(action.cwd);
  }

  /** GitHub repos behind the remotes of an already validated folder. */
  listGithubRepos(cwd: string): Promise<string[]> {
    return this.listRemoteRepoKeys(cwd);
  }

  private async listRemoteRepoKeys(cwd: string): Promise<string[]> {
    try {
      const refs = await listGitHubReposForCwd(cwd, this.orchGitRunner);
      return refs.map((r) => `${r.owner}/${r.repo}`);
    } catch {
      return [];
    }
  }

  /** Repo whose issues a job works on, or null when it cannot be told for sure. */
  private async resolveIssueRepoKey(action: ScheduleAction): Promise<string | null> {
    if (action.kind !== 'new_session') return null;
    if (action.issueWorker?.repo) return action.issueWorker.repo.toLowerCase();
    if (this.customResolveRepo) {
      return this.resolveRepoKeyForCwd(action.cwd).catch(() => null);
    }
    // With several GitHub remotes `gh` may pick any of them, so `origin` alone proves nothing.
    const repos = await this.listRemoteRepoKeys(action.cwd);
    return repos.length === 1 ? repos[0].toLowerCase() : null;
  }

  private async findRepoMismatch(action: ScheduleAction): Promise<string | null> {
    if (!isIssueWorkerEnabled(action)) return null;
    const { repo } = action.issueWorker;
    if (!repo) return null;
    const found = await this.listRemoteRepoKeys(action.cwd);
    if (found.length === 0 || found.some((r) => r.toLowerCase() === repo.toLowerCase())) return null;
    return `Folder "${action.cwd}" has GitHub remotes for ${found.join(', ')}, but the issue worker is configured for ${repo}`;
  }

  private async assertRepoMatchesFolder(action: ScheduleAction): Promise<void> {
    const err = await this.findRepoMismatch(action);
    if (err) throw new ScheduleValidationError(err);
  }

  private async findSameRepoOverlapError(
    targetAction: ScheduleAction,
    excludeJobId?: string,
  ): Promise<string | null> {
    const targetKind = getAutonomousRepoKind(targetAction);
    if (!targetKind) return null;
    const oppositeKind = targetKind === 'orch' ? 'issue_worker' : 'orch';
    const targetCwd =
      targetAction.kind === 'orch' || targetAction.kind === 'new_session'
        ? canonicalizeCwdPath(targetAction.cwd)
        : null;
    let targetRepoKey: string | null | undefined;
    const getTargetRepoKey = async (): Promise<string | null> => {
      if (targetRepoKey === undefined) {
        targetRepoKey = await this.resolveRepoKeyForAction(targetAction);
      }
      return targetRepoKey;
    };

    const candidates = this.state.jobs.filter(
      (j) =>
        j.id !== excludeJobId &&
        OVERLAP_ACTIVE_STATUSES.has(j.status) &&
        getAutonomousRepoKind(j.action) === oppositeKind,
    );
    for (const other of candidates) {
      const otherCwd =
        other.action.kind === 'orch' || other.action.kind === 'new_session'
          ? canonicalizeCwdPath(other.action.cwd)
          : null;
      if (targetCwd && otherCwd && targetCwd === otherCwd) {
        const repoLabel = (await getTargetRepoKey()) ?? targetCwd;
        return buildOverlapErrorMessage(targetKind, repoLabel, other.name);
      }
      const resolvedTargetRepo = await getTargetRepoKey();
      if (resolvedTargetRepo) {
        const otherRepoKey = await this.resolveRepoKeyForAction(other.action);
        if (otherRepoKey && otherRepoKey === resolvedTargetRepo) {
          return buildOverlapErrorMessage(targetKind, resolvedTargetRepo, other.name);
        }
      }
    }

    // Also guard against live detached orch runs whose job may be paused or deleted.
    if (targetKind === 'issue_worker') {
      const liveOrchEntries: Array<{ jobId: string; cwd: string }> = [];
      const seenRunIds = new Set<string>();
      if (this.state.activeOrchRuns) {
        for (const [runId, rec] of Object.entries(this.state.activeOrchRuns)) {
          if (excludeJobId && rec.jobId === excludeJobId) continue;
          seenRunIds.add(runId);
          liveOrchEntries.push({ jobId: rec.jobId, cwd: rec.cwd });
        }
      }
      for (const [runId, pending] of this.pendingOrchRuns.entries()) {
        if (seenRunIds.has(runId)) continue;
        if (excludeJobId && pending.jobId === excludeJobId) continue;
        liveOrchEntries.push({ jobId: pending.jobId, cwd: pending.cwd });
      }
      for (const entry of liveOrchEntries) {
        const otherCwd = canonicalizeCwdPath(entry.cwd);
        const otherName = this.findJob(entry.jobId)?.name ?? 'active orch run';
        if (targetCwd && targetCwd === otherCwd) {
          const repoLabel = (await getTargetRepoKey()) ?? targetCwd;
          return buildOverlapErrorMessage(targetKind, repoLabel, otherName);
        }
        const resolvedTargetRepo = await getTargetRepoKey();
        if (resolvedTargetRepo) {
          const otherRepoKey = await this.resolveRepoKeyForCwd(entry.cwd);
          if (otherRepoKey && otherRepoKey === resolvedTargetRepo) {
            return buildOverlapErrorMessage(targetKind, resolvedTargetRepo, otherName);
          }
        }
      }
    }

    return null;
  }

  private async assertNoSameRepoOverlap(
    targetAction: ScheduleAction,
    excludeJobId?: string,
  ): Promise<void> {
    const err = await this.findSameRepoOverlapError(targetAction, excludeJobId);
    if (err) {
      throw new ScheduleValidationError(err);
    }
  }

  private emitNotification(
    job: ScheduleJob,
    run: ScheduleRun,
    kind: 'schedule_started' | 'schedule_completed' | 'schedule_failed',
  ): void {
    if (!this.notificationStore) return;
    // The prompt was only delivered: the chat reports its own completion when it is really finished.
    if (
      kind === 'schedule_completed' &&
      job.action.kind !== 'shell' &&
      job.action.kind !== 'orch' &&
      job.trigger.kind !== 'quota_paced'
    ) {
      return;
    }
    let agent: AgentType = 'native';
    let cwd = process.cwd();
    if (job.action.kind === 'new_session') {
      agent = run.selectedBucket ? bucketToAgent(run.selectedBucket) : job.action.agent;
      cwd = job.action.cwd;
    } else if (job.action.kind === 'shell' || job.action.kind === 'orch') {
      cwd = job.action.cwd;
    } else if (job.action.kind === 'follow_up') {
      cwd = this.sessionManager?.getSessionCwd?.(job.action.sessionId) ?? cwd;
    }

    const sessionId = job.action.kind === 'follow_up' ? job.action.sessionId : run.sessionId;
    const projectCwd = sessionId ? (this.sessionManager?.getSessionProjectCwd?.(sessionId) ?? undefined) : undefined;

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
      projectCwd,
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

  private restoreQuotaPacedBackoff(nowMs: number): boolean {
    this.quotaPacedCooldownUntilMs.clear();
    this.quotaPacedShortRunStreak.clear();
    this.quotaPacedFailStreak.clear();
    const persisted = this.state.quotaPacedBackoff;
    if (!persisted) return false;
    const validJobIds = new Set(this.state.jobs.map((j) => j.id));
    let changed = false;
    for (const [jobId, entry] of Object.entries(persisted)) {
      if (!validJobIds.has(jobId)) {
        changed = true;
        continue;
      }
      if (entry.cooldownUntilMs !== undefined) {
        if (entry.cooldownUntilMs > nowMs) {
          this.quotaPacedCooldownUntilMs.set(jobId, entry.cooldownUntilMs);
        } else {
          changed = true;
        }
      }
      if (entry.shortRunStreak !== undefined && entry.shortRunStreak > 0) {
        this.quotaPacedShortRunStreak.set(jobId, entry.shortRunStreak);
      }
      if (entry.failStreak !== undefined && entry.failStreak > 0) {
        this.quotaPacedFailStreak.set(jobId, entry.failStreak);
      }
    }
    return changed;
  }

  private syncQuotaPacedBackoffToState(): void {
    const backoff = Object.create(null) as Record<string, QuotaPacedBackoffState>;
    const jobIds = new Set<string>([
      ...this.quotaPacedCooldownUntilMs.keys(),
      ...this.quotaPacedShortRunStreak.keys(),
      ...this.quotaPacedFailStreak.keys(),
    ]);
    for (const jobId of jobIds) {
      const cooldownUntilMs = this.quotaPacedCooldownUntilMs.get(jobId);
      const shortRunStreak = this.quotaPacedShortRunStreak.get(jobId);
      const failStreak = this.quotaPacedFailStreak.get(jobId);
      const entry: QuotaPacedBackoffState = {
        ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
        ...(shortRunStreak !== undefined && shortRunStreak > 0 ? { shortRunStreak } : {}),
        ...(failStreak !== undefined && failStreak > 0 ? { failStreak } : {}),
      };
      if (
        entry.cooldownUntilMs !== undefined ||
        entry.shortRunStreak !== undefined ||
        entry.failStreak !== undefined
      ) {
        backoff[jobId] = entry;
      }
    }
    this.state.quotaPacedBackoff = backoff;
  }

  private persist(): void {
    this.syncQuotaPacedBackoffToState();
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
