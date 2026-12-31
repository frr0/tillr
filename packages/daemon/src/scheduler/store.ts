import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QuotaBucketId, ScheduleJob, ScheduleJobStatus, ScheduleRun } from '@tillr/shared';
import { tillrConfigDir } from '../legacy.js';

export const MAX_RUNS_PER_JOB = 25;
export const MAX_SHELL_OUTPUT_BYTES = 64 * 1024;
const TRUNCATION_PREFIX = '... [output truncated]\n';

export interface QuotaWaitMeta {
  waitForResetTargetMs?: number;
  sawDepleted?: boolean;
}

export interface QuotaPacedBackoffState {
  cooldownUntilMs?: number;
  shortRunStreak?: number;
  failStreak?: number;
}

export interface ActiveOrchRunRecord {
  runId: string;
  jobId: string;
  cwd: string;
  maxIssues: number;
  stateDir: string;
  startedAt: string;
  existingRunDirs: string[];
  unitName?: string;
  previousStatus?: ScheduleJobStatus;
  triggeredBySchedule?: boolean;
  quotaPaced?: boolean;
  selectedBucket?: QuotaBucketId;
}

export interface PersistedScheduleState {
  version: 1;
  jobs: ScheduleJob[];
  runs: Record<string, ScheduleRun[]>;
  quotaWaitMeta: Record<string, QuotaWaitMeta>;
  /** Job id -> content hash of its pending external approval. */
  externalApprovalHashes?: Record<string, string>;
  quotaPacedBackoff?: Record<string, QuotaPacedBackoffState>;
  activeOrchRuns?: Record<string, ActiveOrchRunRecord>;
}

export function defaultSchedulesPath(): string {
  return path.join(tillrConfigDir(), 'schedules.json');
}

export function truncateShellOutput(output: string, maxBytes: number = MAX_SHELL_OUTPUT_BYTES): string {
  if (!output) return output;
  const buf = Buffer.from(output, 'utf8');
  if (buf.length <= maxBytes) return output;
  const prefixBuf = Buffer.from(TRUNCATION_PREFIX, 'utf8');
  const keepBytes = Math.max(0, maxBytes - prefixBuf.length);
  // Keep the tail so the latest command output and error messages remain visible.
  let start = buf.length - keepBytes;
  // Advance past any UTF-8 continuation bytes (0b10xxxxxx) so we never split a code point.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return TRUNCATION_PREFIX + buf.subarray(start).toString('utf8');
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeRecordKey(key: string): boolean {
  return !FORBIDDEN_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function emptyScheduleState(): PersistedScheduleState {
  return {
    version: 1,
    jobs: [],
    runs: Object.create(null) as Record<string, ScheduleRun[]>,
    quotaWaitMeta: Object.create(null) as Record<string, QuotaWaitMeta>,
    externalApprovalHashes: Object.create(null) as Record<string, string>,
    quotaPacedBackoff: Object.create(null) as Record<string, QuotaPacedBackoffState>,
    activeOrchRuns: Object.create(null) as Record<string, ActiveOrchRunRecord>,
  };
}

export class ScheduleStore {
  private lastLoadHadError = false;

  constructor(private readonly filePath: string = defaultSchedulesPath()) {}

  getPath(): string {
    return this.filePath;
  }

  hadLoadError(): boolean {
    return this.lastLoadHadError;
  }

  load(): PersistedScheduleState {
    this.lastLoadHadError = false;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedScheduleState>;
      if (!isPlainRecord(parsed)) {
        return emptyScheduleState();
      }
      const jobs: ScheduleJob[] = [];
      if (Array.isArray(parsed.jobs)) {
        for (const entry of parsed.jobs) {
          if (!isPlainRecord(entry)) continue;
          if (typeof entry.id !== 'string' || !entry.id.trim() || !isSafeRecordKey(entry.id)) {
            continue;
          }
          jobs.push(entry as unknown as ScheduleJob);
        }
      }
      const runs = Object.create(null) as Record<string, ScheduleRun[]>;
      if (isPlainRecord(parsed.runs)) {
        for (const [jobId, list] of Object.entries(parsed.runs)) {
          if (!isSafeRecordKey(jobId)) continue;
          if (Array.isArray(list)) {
            runs[jobId] = list
              .filter((r): r is ScheduleRun => isPlainRecord(r))
              .slice(0, MAX_RUNS_PER_JOB)
              .map((r) => {
                if (r.releasedAt === undefined) return r;
                if (typeof r.releasedAt === 'number' && Number.isFinite(r.releasedAt)) {
                  return r;
                }
                const { releasedAt: _ignored, ...rest } = r;
                return rest as ScheduleRun;
              });
          }
        }
      }
      const quotaWaitMeta = Object.create(null) as Record<string, QuotaWaitMeta>;
      if (isPlainRecord(parsed.quotaWaitMeta)) {
        for (const [jobId, meta] of Object.entries(parsed.quotaWaitMeta)) {
          if (!isSafeRecordKey(jobId)) continue;
          if (isPlainRecord(meta)) {
            const m = meta as QuotaWaitMeta;
            quotaWaitMeta[jobId] = {
              ...(typeof m.waitForResetTargetMs === 'number' && Number.isFinite(m.waitForResetTargetMs)
                ? { waitForResetTargetMs: m.waitForResetTargetMs }
                : {}),
              ...(typeof m.sawDepleted === 'boolean' ? { sawDepleted: m.sawDepleted } : {}),
            };
          }
        }
      }
      const quotaPacedBackoff = Object.create(null) as Record<string, QuotaPacedBackoffState>;
      if (isPlainRecord(parsed.quotaPacedBackoff)) {
        for (const [jobId, entry] of Object.entries(parsed.quotaPacedBackoff)) {
          if (!isSafeRecordKey(jobId)) continue;
          if (!isPlainRecord(entry)) continue;
          const b = entry as QuotaPacedBackoffState;
          const normalized: QuotaPacedBackoffState = {
            ...(typeof b.cooldownUntilMs === 'number' &&
            Number.isFinite(b.cooldownUntilMs) &&
            b.cooldownUntilMs > 0
              ? { cooldownUntilMs: b.cooldownUntilMs }
              : {}),
            ...(typeof b.shortRunStreak === 'number' &&
            Number.isInteger(b.shortRunStreak) &&
            b.shortRunStreak > 0
              ? { shortRunStreak: b.shortRunStreak }
              : {}),
            ...(typeof b.failStreak === 'number' &&
            Number.isInteger(b.failStreak) &&
            b.failStreak > 0
              ? { failStreak: b.failStreak }
              : {}),
          };
          if (
            normalized.cooldownUntilMs !== undefined ||
            normalized.shortRunStreak !== undefined ||
            normalized.failStreak !== undefined
          ) {
            quotaPacedBackoff[jobId] = normalized;
          }
        }
      }
      const activeOrchRuns = Object.create(null) as Record<string, ActiveOrchRunRecord>;
      if (isPlainRecord(parsed.activeOrchRuns)) {
        for (const [runId, entry] of Object.entries(parsed.activeOrchRuns)) {
          if (!isSafeRecordKey(runId) || !isPlainRecord(entry)) continue;
          if (
            typeof entry.runId !== 'string' ||
            typeof entry.jobId !== 'string' ||
            typeof entry.cwd !== 'string' ||
            typeof entry.maxIssues !== 'number' ||
            !Number.isFinite(entry.maxIssues) ||
            typeof entry.stateDir !== 'string' ||
            typeof entry.startedAt !== 'string' ||
            !Array.isArray(entry.existingRunDirs)
          ) {
            continue;
          }
          activeOrchRuns[runId] = {
            runId: entry.runId,
            jobId: entry.jobId,
            cwd: entry.cwd,
            maxIssues: entry.maxIssues,
            stateDir: entry.stateDir,
            startedAt: entry.startedAt,
            existingRunDirs: entry.existingRunDirs.filter((d): d is string => typeof d === 'string'),
            ...(typeof entry.unitName === 'string' && entry.unitName.trim()
              ? { unitName: entry.unitName }
              : {}),
            ...(typeof entry.previousStatus === 'string'
              ? { previousStatus: entry.previousStatus as ScheduleJobStatus }
              : {}),
            ...(typeof entry.triggeredBySchedule === 'boolean'
              ? { triggeredBySchedule: entry.triggeredBySchedule }
              : {}),
            ...(typeof entry.quotaPaced === 'boolean'
              ? { quotaPaced: entry.quotaPaced }
              : {}),
            ...(typeof entry.selectedBucket === 'string' && entry.selectedBucket.trim()
              ? { selectedBucket: entry.selectedBucket as QuotaBucketId }
              : {}),
          };
        }
      }
      const externalApprovalHashes = Object.create(null) as Record<string, string>;
      if (isPlainRecord(parsed.externalApprovalHashes)) {
        for (const [jobId, hash] of Object.entries(parsed.externalApprovalHashes)) {
          if (isSafeRecordKey(jobId) && typeof hash === 'string') externalApprovalHashes[jobId] = hash;
        }
      }
      return {
        version: 1,
        jobs,
        runs,
        quotaWaitMeta,
        externalApprovalHashes,
        quotaPacedBackoff,
        activeOrchRuns,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.lastLoadHadError = true;
        console.warn(`[scheduler] Failed to read ${this.filePath}; starting empty:`, (err as Error).message);
      }
      return emptyScheduleState();
    }
  }

  save(state: PersistedScheduleState): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      const hasBackoff =
        state.quotaPacedBackoff && Object.keys(state.quotaPacedBackoff).length > 0;
      const hasActiveOrch =
        state.activeOrchRuns && Object.keys(state.activeOrchRuns).length > 0;
      const payload: PersistedScheduleState = {
        version: 1,
        jobs: state.jobs,
        runs: state.runs,
        quotaWaitMeta: state.quotaWaitMeta,
        ...(state.externalApprovalHashes && Object.keys(state.externalApprovalHashes).length > 0
          ? { externalApprovalHashes: state.externalApprovalHashes }
          : {}),
        ...(hasBackoff ? { quotaPacedBackoff: state.quotaPacedBackoff } : {}),
        ...(hasActiveOrch ? { activeOrchRuns: state.activeOrchRuns } : {}),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
      throw err;
    }
  }
}
