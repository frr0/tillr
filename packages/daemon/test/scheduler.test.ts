import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateSessionResponse, QuotaResponse, ScheduleStreamEvent } from '@tillr/shared';
import { NotificationStore } from '../src/notifications.js';
import {
  MAX_RUNS_PER_JOB,
  MAX_SHELL_OUTPUT_BYTES,
  ScheduleBusyError,
  SchedulerService,
  ScheduleStore,
  truncateShellOutput,
  type ShellRunner,
} from '../src/scheduler/index.js';

function makeQuota(overrides?: Partial<{
  agyFive: number | null;
  agyWeek: number | null;
  agyFiveResets?: string;
  claudeFive: number | null;
  claudeWeek: number | null;
  claudeFiveResets?: string;
}>): QuotaResponse {
  return {
    agy: {
      fiveHourRemaining: overrides?.agyFive ?? 100,
      weeklyRemaining: overrides?.agyWeek ?? 100,
      ...(overrides?.agyFiveResets ? { fiveHourResets: overrides.agyFiveResets } : {}),
      updatedAt: '2026-12-14T10:00:00Z',
    },
    claude: {
      fiveHourRemaining: overrides?.claudeFive ?? 100,
      weeklyRemaining: overrides?.claudeWeek ?? 100,
      ...(overrides?.claudeFiveResets ? { fiveHourResets: overrides.claudeFiveResets } : {}),
      updatedAt: '2026-12-14T10:00:00Z',
    },
  };
}

describe('SchedulerService', () => {
  let tmpDir: string;
  let storePath: string;
  let currentTimeMs: number;
  let notifications: NotificationStore;
  let sessionManager: {
    createSession: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    queueOrSend: ReturnType<typeof vi.fn>;
    getSessionCwd: ReturnType<typeof vi.fn>;
  };
  let quotaState: QuotaResponse;
  let getQuota: ReturnType<typeof vi.fn>;
  let shellRunner: ReturnType<typeof vi.fn<ShellRunner>>;

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-sched-')));
    storePath = path.join(tmpDir, 'schedules.json');
    currentTimeMs = Date.parse('2026-12-14T10:00:00Z');
    notifications = new NotificationStore();
    sessionManager = {
      createSession: vi.fn(async () => ({ sessionId: 'sess-new-1' } as CreateSessionResponse)),
      sendMessage: vi.fn(),
      queueOrSend: vi.fn(() => ({ outcome: 'sent' as const, queue: [] })),
      getSessionCwd: vi.fn(() => tmpDir),
    };
    quotaState = makeQuota();
    getQuota = vi.fn(async () => quotaState);
    shellRunner = vi.fn<ShellRunner>(async () => ({ exitCode: 0, output: 'ok\n' }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function createService() {
    return new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota },
      sessionManager,
      notificationStore: notifications,
      shellRunner,
    });
  }

  it('persists jobs atomically with 0600 permissions and truncates shell output', async () => {
    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Build check',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo hi' },
    });

    const stat = await fs.stat(storePath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const huge = 'A'.repeat(MAX_SHELL_OUTPUT_BYTES + 10_000);
    const truncated = truncateShellOutput(huge);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(MAX_SHELL_OUTPUT_BYTES);
    expect(truncated).toContain('[output truncated]');

    svc.stop();

    // Reload in a fresh service instance
    const svc2 = createService();
    svc2.start();
    expect(svc2.getJob(job.id)?.name).toBe('Build check');
    svc2.stop();
  });

  it('executes new_session with default auto permissionMode and scheduler source', async () => {
    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Nightly audit',
      trigger: { kind: 'at', runAt: '2026-12-14T11:00:00Z' },
      action: {
        kind: 'new_session',
        cwd: tmpDir,
        agent: 'claude',
        prompt: 'Audit the repo',
        model: 'claude-sonnet-4-5',
      },
    });

    svc.runNow(job.id);
    await svc.waitForIdle();

    expect(sessionManager.createSession).toHaveBeenCalledWith({
      agent: 'claude',
      cwd: tmpDir,
      permissionMode: 'auto',
      model: 'claude-sonnet-4-5',
    });
    expect(sessionManager.sendMessage).toHaveBeenCalledWith(
      'sess-new-1',
      'Audit the repo',
      undefined,
      'scheduler',
    );
    const runs = svc.getRuns(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'completed', sessionId: 'sess-new-1' });
    expect(notifications.list().map((n) => n.kind)).toEqual([
      'schedule_completed',
      'schedule_started',
    ]);
    expect(notifications.list()[0].scheduleId).toBe(job.id);
    svc.stop();
  });

  it('executes follow_up via queueOrSend and reports failure when session is missing', async () => {
    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Ping session',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'follow_up', sessionId: 'sess-42', prompt: 'Status?' },
    });

    svc.runNow(job.id);
    await svc.waitForIdle();
    expect(sessionManager.queueOrSend).toHaveBeenCalledWith(
      'sess-42',
      'Status?',
      undefined,
      'scheduler',
    );
    expect(svc.getRuns(job.id)[0].status).toBe('completed');

    sessionManager.queueOrSend.mockImplementationOnce(() => {
      throw new Error('Session sess-42 not found');
    });
    svc.runNow(job.id);
    await svc.waitForIdle();
    expect(svc.getRuns(job.id)[0]).toMatchObject({
      status: 'failed',
      error: 'Session sess-42 not found',
    });
    expect(notifications.list()[0].kind).toBe('schedule_failed');
    svc.stop();
  });

  it('executes shell action, captures non-zero exit code, and prevents overlapping runs', async () => {
    let release!: () => void;
    shellRunner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ exitCode: 2, output: 'boom' });
        }),
    );

    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Failing shell',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'exit 2', timeoutMs: 5_000 },
    });

    svc.runNow(job.id);
    expect(() => svc.runNow(job.id)).toThrow(ScheduleBusyError);

    release();
    await svc.waitForIdle();

    expect(shellRunner).toHaveBeenCalledWith(tmpDir, 'exit 2', 5_000);
    expect(svc.getRuns(job.id)[0]).toMatchObject({
      status: 'failed',
      exitCode: 2,
      output: 'boom',
      error: 'Command exited with code 2',
    });
    svc.stop();
  });

  it('recovers stale running runs and applies missedPolicy skip vs run_now on restart', async () => {
    const store = new ScheduleStore(storePath);
    store.save({
      version: 1,
      jobs: [
        {
          id: 'stale-job',
          name: 'Stale',
          trigger: { kind: 'at', runAt: '2026-12-14T09:00:00Z' },
          action: { kind: 'shell', cwd: tmpDir, command: 'echo stale' },
          missedPolicy: 'skip',
          status: 'running',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T09:00:00Z',
          runCount: 1,
        },
        {
          id: 'skip-at',
          name: 'Skip at',
          trigger: { kind: 'at', runAt: '2026-12-14T09:30:00Z' },
          action: { kind: 'shell', cwd: tmpDir, command: 'echo skip' },
          missedPolicy: 'skip',
          status: 'scheduled',
          nextRunAt: '2026-12-14T09:30:00Z',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T08:00:00Z',
          runCount: 0,
        },
        {
          id: 'run-now-interval',
          name: 'Missed interval',
          trigger: { kind: 'interval', everyMs: 300_000 },
          action: { kind: 'shell', cwd: tmpDir, command: 'echo missed' },
          missedPolicy: 'run_now',
          status: 'scheduled',
          nextRunAt: '2026-12-14T09:50:00Z',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T09:50:00Z',
          runCount: 0,
        },
      ],
      runs: {
        'stale-job': [
          {
            id: 'stale-run',
            jobId: 'stale-job',
            status: 'running',
            triggeredAt: '2026-12-14T09:00:00Z',
            triggerReason: 'at',
          },
        ],
        'skip-at': [],
        'run-now-interval': [],
      },
      quotaWaitMeta: {},
    });

    const svc = createService();
    svc.start();
    await svc.waitForIdle();

    expect(svc.getJob('stale-job')?.status).toBe('failed');
    expect(svc.getRuns('stale-job')[0]).toMatchObject({
      status: 'failed',
      error: 'Interrupted by daemon restart',
    });

    expect(svc.getJob('skip-at')?.status).toBe('completed');
    expect(svc.getRuns('skip-at')).toHaveLength(0);

    expect(svc.getJob('run-now-interval')?.status).toBe('scheduled');
    expect(svc.getRuns('run-now-interval')).toHaveLength(1);
    expect(svc.getRuns('run-now-interval')[0].triggerReason).toBe('missed_run');
    expect(shellRunner).toHaveBeenCalledTimes(1);
    expect(shellRunner).toHaveBeenCalledWith(tmpDir, 'echo missed', 5 * 60_000);
    svc.stop();
  });

  it('bounds run history to MAX_RUNS_PER_JOB', async () => {
    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Many runs',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo ok' },
    });

    for (let i = 0; i < MAX_RUNS_PER_JOB + 5; i++) {
      svc.runNow(job.id);
      await svc.waitForIdle();
    }

    expect(svc.getRuns(job.id)).toHaveLength(MAX_RUNS_PER_JOB);
    expect(svc.getJob(job.id)?.runCount).toBe(MAX_RUNS_PER_JOB + 5);
    svc.stop();
  });

  it('does zero quota polling when no quota_ready jobs are active', async () => {
    vi.useFakeTimers();
    const svc = createService();
    svc.start();
    await svc.createJob({
      name: 'Regular shell',
      trigger: { kind: 'interval', everyMs: 60 * 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo hi' },
    });

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(getQuota).not.toHaveBeenCalled();
    svc.stop();
  });

  it('handles quota_ready firing and waitForReset semantics', async () => {
    const events: ScheduleStreamEvent[] = [];
    const svc = createService();
    svc.subscribe((ev) => events.push(ev));
    svc.start();

    // 1. Depleted quota -> waits until threshold met
    quotaState = makeQuota({
      claudeFive: 10,
      claudeWeek: 80,
      claudeFiveResets: '2026-12-14T10:30:00Z',
    });

    const job = await svc.createJob({
      name: 'Wait for Claude',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 80 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo go' },
    });

    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(svc.getJob(job.id)?.quotaStatus?.remainingFiveHourPct).toBe(10);
    expect(svc.getJob(job.id)?.quotaStatus?.resetsAt).toBe('2026-12-14T10:30:00.000Z');
    expect(shellRunner).not.toHaveBeenCalled();

    // Quota recovers -> fires!
    quotaState = makeQuota({
      claudeFive: 95,
      claudeWeek: 80,
      claudeFiveResets: '2026-12-14T15:00:00Z',
    });
    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(svc.getJob(job.id)?.status).toBe('completed');
    expect(shellRunner).toHaveBeenCalledTimes(1);

    // 2. waitForReset: true while already above threshold -> waits until reset window elapses
    const resetJob = await svc.createJob({
      name: 'Wait for reset window',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 50, waitForReset: true },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo reset-fired' },
    });

    await svc.pollQuotaNow();
    expect(svc.getJob(resetJob.id)?.status).toBe('waiting_quota');
    expect(shellRunner).toHaveBeenCalledTimes(1);

    // Advance past the recorded reset window (15:00Z)
    currentTimeMs = Date.parse('2026-12-14T15:01:00Z');
    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(svc.getJob(resetJob.id)?.status).toBe('completed');
    expect(shellRunner).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'run_updated')).toBe(true);
    svc.stop();
  });

  it('supports pause, resume, edit, and delete lifecycle', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Editable',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo v1' },
    });

    const paused = svc.pauseJob(job.id);
    expect(paused.status).toBe('paused');
    expect(paused.nextRunAt).toBeUndefined();

    const updated = await svc.updateJob(job.id, {
      name: 'Edited',
      trigger: { kind: 'cron', expression: '0 9 * * *' },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo v2' },
    });
    expect(updated.name).toBe('Edited');
    expect(updated.status).toBe('paused');

    const resumed = svc.resumeJob(job.id);
    expect(resumed.status).toBe('scheduled');
    expect(resumed.nextRunAt).toBeDefined();

    svc.deleteJob(job.id);
    expect(svc.getJob(job.id)).toBeNull();
    svc.stop();
  });
});
