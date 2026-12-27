import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateSessionResponse, QuotaResponse, ScheduleStreamEvent } from '@tillr/shared';
import { NotificationStore } from '../src/notifications.js';
import {
  defaultShellRunner,
  MAX_RUNS_PER_JOB,
  MAX_SHELL_OUTPUT_BYTES,
  ScheduleBusyError,
  ScheduleNotFoundError,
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

    await svc.runNow(job.id);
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
    // The chat notifies its own completion: the schedule must not announce it at delivery time.
    expect(notifications.list().map((n) => n.kind)).toEqual(['schedule_started']);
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

    await svc.runNow(job.id);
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
    await svc.runNow(job.id);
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

    await svc.runNow(job.id);
    await expect(svc.runNow(job.id)).rejects.toThrow(ScheduleBusyError);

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
      await svc.runNow(job.id);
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

    const resumed = await svc.resumeJob(job.id);
    expect(resumed.status).toBe('scheduled');
    expect(resumed.nextRunAt).toBeDefined();

    svc.deleteJob(job.id);
    expect(svc.getJob(job.id)).toBeNull();
    svc.stop();
  });

  it('does not double-fire cron trigger when timer wakes within 25ms early tolerance', async () => {
    vi.useFakeTimers();
    currentTimeMs = Date.parse('2026-12-14T10:00:00.000Z');
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Every minute cron',
      trigger: { kind: 'cron', expression: '* * * * *', timezone: 'UTC' },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo tick' },
    });
    expect(svc.getJob(job.id)?.nextRunAt).toBe('2026-12-14T10:01:00.000Z');

    // Simulate OS waking the timer 20ms early (within the 25ms tolerance).
    currentTimeMs = Date.parse('2026-12-14T10:00:59.980Z');
    await vi.advanceTimersByTimeAsync(60_000);
    await svc.waitForIdle();

    expect(shellRunner).toHaveBeenCalledTimes(1);
    expect(svc.getJob(job.id)?.nextRunAt).toBe('2026-12-14T10:02:00.000Z');
    svc.stop();
  });

  it('throws ScheduleNotFoundError when job is deleted while updateJob awaits validateCwd', async () => {
    let releaseCwd!: (value: string) => void;
    const validateCwd = vi.fn(
      (cwd: string) =>
        new Promise<string>((resolve) => {
          releaseCwd = resolve;
          void cwd;
        }),
    );
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      shellRunner,
      validateCwd,
    });
    svc.start();

    const createPromise = svc.createJob({
      name: 'TOCTOU job',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo hi' },
    });
    releaseCwd(tmpDir);
    const job = await createPromise;

    const updatePromise = svc.updateJob(job.id, {
      action: { kind: 'shell', cwd: tmpDir, command: 'echo updated' },
    });
    // Wait until validateCwd is invoked, then delete concurrently.
    await Promise.resolve();
    svc.deleteJob(job.id);
    releaseCwd(tmpDir);

    await expect(updatePromise).rejects.toThrow(ScheduleNotFoundError);
    svc.stop();
  });

  it('rejects resumeJob and trigger updates with ScheduleBusyError while running', async () => {
    let release!: () => void;
    shellRunner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ exitCode: 0, output: 'done' });
        }),
    );

    const svc = createService();
    svc.start();
    const job = await svc.createJob({
      name: 'Busy job',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'sleep 1' },
    });

    await svc.runNow(job.id);
    await expect(svc.resumeJob(job.id)).rejects.toThrow(ScheduleBusyError);
    await expect(
      svc.updateJob(job.id, { trigger: { kind: 'interval', everyMs: 120_000 } }),
    ).rejects.toThrow(ScheduleBusyError);

    release();
    await svc.waitForIdle();
    svc.stop();
  });

  it('evaluates missedPolicy on startup for persisted at jobs missing nextRunAt', async () => {
    const store = new ScheduleStore(storePath);
    store.save({
      version: 1,
      jobs: [
        {
          id: 'at-no-next-run',
          name: 'Past at without nextRunAt',
          trigger: { kind: 'at', runAt: '2026-12-14T09:00:00Z' },
          action: { kind: 'shell', cwd: tmpDir, command: 'echo catchup' },
          missedPolicy: 'run_now',
          status: 'scheduled',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T08:00:00Z',
          runCount: 0,
        },
        {
          id: 'at-no-next-skip',
          name: 'Past at skip without nextRunAt',
          trigger: { kind: 'at', runAt: '2026-12-14T09:00:00Z' },
          action: { kind: 'shell', cwd: tmpDir, command: 'echo skip' },
          missedPolicy: 'skip',
          status: 'scheduled',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T08:00:00Z',
          runCount: 0,
        },
      ],
      runs: {},
      quotaWaitMeta: {},
    });

    const svc = createService();
    svc.start();
    await svc.waitForIdle();

    expect(svc.getRuns('at-no-next-run')).toHaveLength(1);
    expect(svc.getRuns('at-no-next-run')[0].triggerReason).toBe('missed_run');
    expect(svc.getJob('at-no-next-skip')?.status).toBe('completed');
    expect(svc.getRuns('at-no-next-skip')).toHaveLength(0);
    svc.stop();
  });

  it('re-validates cwd immediately before shell execution', async () => {
    let allow = true;
    const validateCwd = vi.fn(async (cwd: string) => {
      if (!allow) throw new Error('cwd escaped root');
      return cwd;
    });
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      shellRunner,
      validateCwd,
    });
    svc.start();

    const job = await svc.createJob({
      name: 'Cwd recheck',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo secret' },
    });

    allow = false;
    await svc.runNow(job.id);
    await svc.waitForIdle();

    expect(shellRunner).not.toHaveBeenCalled();
    expect(svc.getRuns(job.id)[0]).toMatchObject({
      status: 'failed',
      error: 'cwd escaped root',
    });
    svc.stop();
  });

  it('caps concurrent shell executions with semaphore', async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    shellRunner.mockImplementation(
      () =>
        new Promise((resolve) => {
          active++;
          maxActive = Math.max(maxActive, active);
          releases.push(() => {
            active--;
            resolve({ exitCode: 0, output: 'ok' });
          });
        }),
    );

    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      shellRunner,
      maxConcurrentShell: 2,
    });
    svc.start();

    const jobs = [];
    for (let i = 0; i < 5; i++) {
      jobs.push(
        await svc.createJob({
          name: `Job ${i}`,
          trigger: { kind: 'interval', everyMs: 60_000 },
          action: { kind: 'shell', cwd: tmpDir, command: `echo ${i}` },
        }),
      );
    }

    for (const j of jobs) await svc.runNow(j.id);
    await Promise.resolve();
    expect(maxActive).toBe(2);

    while (releases.length > 0 || active > 0) {
      const next = releases.shift();
      if (next) next();
      await Promise.resolve();
      await Promise.resolve();
    }
    await svc.waitForIdle();
    expect(maxActive).toBe(2);
    svc.stop();
  });

  it('cancels queued shell jobs when stop() is called while another is running', async () => {
    let releaseFirst!: () => void;
    shellRunner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ exitCode: 0, output: 'first' });
        }),
    );

    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      shellRunner,
      maxConcurrentShell: 1,
    });
    svc.start();

    const j1 = await svc.createJob({
      name: 'Shell 1',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo 1' },
    });
    const j2 = await svc.createJob({
      name: 'Shell 2',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo 2' },
    });
    const j3 = await svc.createJob({
      name: 'Shell 3',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo 3' },
    });

    await svc.runNow(j1.id);
    await svc.runNow(j2.id);
    await svc.runNow(j3.id);
    await Promise.resolve();
    expect(shellRunner).toHaveBeenCalledTimes(1);

    svc.stop();
    releaseFirst();
    await svc.waitForIdle();

    expect(shellRunner).toHaveBeenCalledTimes(1);
    expect(svc.getRuns(j2.id)[0]?.status).toBe('failed');
    expect(svc.getRuns(j2.id)[0]?.error).toBe('Cancelled: scheduler stopped');
    expect(svc.getRuns(j3.id)[0]?.status).toBe('failed');
    expect(svc.getRuns(j3.id)[0]?.error).toBe('Cancelled: scheduler stopped');
  });

  it('handles >512KB stdout/stderr with rolling tail truncation and cleans up timed-out grandchildren', async () => {
    const bigRes = await defaultShellRunner(
      tmpDir,
      `node -e "process.stdout.write('A'.repeat(600000), () => { process.stderr.write('TAIL-END-MARKER'); })"`,
      10_000,
    );
    expect(bigRes.exitCode).toBe(0);
    expect(Buffer.byteLength(bigRes.output, 'utf8')).toBeLessThanOrEqual(MAX_SHELL_OUTPUT_BYTES);
    expect(bigRes.output).toContain('[output truncated]');
    expect(bigRes.output).toContain('TAIL-END-MARKER');

    if (process.platform !== 'win32') {
      const pidFile = path.join(tmpDir, 'grandchild.pid');
      const timeoutRes = await defaultShellRunner(
        tmpDir,
        `node -e 'const fs=require("fs"),cp=require("child_process");const c=cp.spawn("sleep",["30"]);fs.writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000)' ${JSON.stringify(pidFile)}`,
        400,
      );
      expect(timeoutRes.exitCode).toBe(124);
      expect(timeoutRes.output).toMatch(/timed out after 400ms/i);

      const childPid = Number.parseInt(await fs.readFile(pidFile, 'utf8'), 10);
      expect(Number.isFinite(childPid)).toBe(true);
      // A killed orphan stays visible as a zombie until init reaps it; `sleep 30` far outlives this wait.
      await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(), { timeout: 2_000 });
    }
  });

  it('terminates active spawned shell processes when stop() is called', async () => {
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
    });
    svc.start();
    const job = await svc.createJob({
      name: 'Long shell',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: tmpDir, command: 'sleep 30', timeoutMs: 25_000 },
    });

    const startMs = Date.now();
    await svc.runNow(job.id);
    await new Promise((r) => setTimeout(r, 150));
    svc.stop();
    await svc.waitForIdle();

    expect(Date.now() - startMs).toBeLessThan(5_000);
    const run = svc.getRuns(job.id)[0];
    expect(run.status).toBe('failed');
    expect(run.exitCode).not.toBe(124);
  });

  it('passes forceRefresh=true and repolls immediately when a quota_ready job is created mid-poll', async () => {
    vi.useFakeTimers();
    let releaseFirstPoll!: (q: QuotaResponse) => void;
    getQuota
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstPoll = resolve;
          }),
      )
      .mockResolvedValueOnce(
        makeQuota({ claudeFive: 100, claudeWeek: 100 }),
      );

    const svc = createService();
    svc.start();

    const first = await svc.createJob({
      name: 'First quota job',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 90 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo first' },
    });

    const pollPromise = svc.pollQuotaNow();
    expect(getQuota).toHaveBeenCalledWith(true);

    // Create a second quota_ready job while the first poll is still in flight.
    const second = await svc.createJob({
      name: 'Second quota job',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 50 },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo second' },
    });

    // First poll returns depleted quota.
    releaseFirstPoll(makeQuota({ claudeFive: 10, claudeWeek: 100, claudeFiveResets: '2026-12-14T11:00:00Z' }));
    await pollPromise;

    // Immediate follow-up poll should fire and run both jobs on fresh quota.
    await vi.advanceTimersByTimeAsync(10);
    await svc.waitForIdle();

    expect(getQuota).toHaveBeenCalledTimes(2);
    expect(getQuota).toHaveBeenNthCalledWith(2, true);
    expect(svc.getJob(first.id)?.status).toBe('completed');
    expect(svc.getJob(second.id)?.status).toBe('completed');
    svc.stop();
  });

  it('does not latch past resetsAtMs for waitForReset jobs', async () => {
    const svc = createService();
    svc.start();

    quotaState = makeQuota({
      claudeFive: 90,
      claudeWeek: 90,
      // 2 minutes in the past (within clock grace window)
      claudeFiveResets: '2026-12-14T09:58:00Z',
    });

    const job = await svc.createJob({
      name: 'Wait reset past',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 50, waitForReset: true },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo should-wait' },
    });

    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(shellRunner).not.toHaveBeenCalled();

    // Still should NOT fire merely because a past reset existed before latching.
    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(shellRunner).not.toHaveBeenCalled();
    svc.stop();
  });

  it('does not misfire waitForReset jobs after a transient snap.error poll', async () => {
    const svc = createService();
    svc.start();

    const fullQuota = makeQuota({
      claudeFive: 90,
      claudeWeek: 90,
      claudeFiveResets: '2026-12-14T15:00:00Z',
    });
    quotaState = fullQuota;

    const job = await svc.createJob({
      name: 'Wait reset transient error',
      trigger: { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 50, waitForReset: true },
      action: { kind: 'shell', cwd: tmpDir, command: 'echo should-not-fire' },
    });

    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(shellRunner).not.toHaveBeenCalled();

    // Transient provider error must not mark the job as having seen depleted quota.
    quotaState = {
      ...fullQuota,
      claude: { ...fullQuota.claude, error: 'temporary timeout' },
    };
    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(shellRunner).not.toHaveBeenCalled();

    // Full quota returns before reset window elapses -> must still wait.
    quotaState = fullQuota;
    await svc.pollQuotaNow();
    expect(svc.getJob(job.id)?.status).toBe('waiting_quota');
    expect(shellRunner).not.toHaveBeenCalled();
    svc.stop();
  });

  it('guards prototype keys and marks corrupted persisted jobs failed instead of crashing startup', async () => {
    await fs.writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        jobs: [
          null,
          { id: '__proto__', name: 'Evil' },
          {
            id: 'corrupt-cron',
            name: 'Corrupt cron',
            trigger: { kind: 'cron', expression: 'not valid' },
            action: { kind: 'shell', cwd: tmpDir, command: 'echo nope' },
            missedPolicy: 'skip',
            status: 'scheduled',
            createdAt: '2026-12-14T08:00:00Z',
            updatedAt: '2026-12-14T08:00:00Z',
            runCount: 0,
          },
          {
            id: 'valid-job',
            name: 'Valid job',
            trigger: { kind: 'interval', everyMs: 120_000 },
            action: { kind: 'shell', cwd: tmpDir, command: 'echo ok' },
            missedPolicy: 'skip',
            status: 'scheduled',
            nextRunAt: '2026-12-14T11:00:00Z',
            createdAt: '2026-12-14T08:00:00Z',
            updatedAt: '2026-12-14T08:00:00Z',
            runCount: 0,
          },
        ],
        runs: { __proto__: [], constructor: [] },
        quotaWaitMeta: { prototype: { sawDepleted: true } },
      }),
      'utf8',
    );

    const store = new ScheduleStore(storePath);
    const loaded = store.load();
    expect(Object.getPrototypeOf(loaded.runs)).toBeNull();
    expect(Object.getPrototypeOf(loaded.quotaWaitMeta)).toBeNull();
    expect(loaded.jobs.map((j) => j.id)).toEqual(['corrupt-cron', 'valid-job']);

    const svc = createService();
    svc.start();
    expect(svc.getJob('corrupt-cron')?.status).toBe('failed');
    expect(svc.getJob('corrupt-cron')?.lastError).toMatch(/invalid/i);
    expect(svc.getJob('valid-job')?.status).toBe('scheduled');
    svc.stop();
  });
});
