import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentType,
  CreateSessionResponse,
  QuotaResponse,
  StreamEventPayload,
} from '@tillr/shared';
import { NotificationStore } from '../src/notifications.js';
import type { SessionEventHook } from '../src/sessions/sessionManager.js';
import {
  QUOTA_PACED_COMPLETED_COOLDOWN_MS,
  QUOTA_PACED_MAX_BACKOFF_MS,
  QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS,
  QUOTA_PACED_SHORT_RUN_THRESHOLD_MS,
} from '../src/scheduler/scheduler.js';
import {
  QUOTA_PACED_CONCURRENCY_WAIT_MS,
  QUOTA_PACED_WRAP_UP_PROMPT,
  ScheduleBusyError,
  SchedulerService,
  ScheduleStore,
  ScheduleValidationError,
  validateCreateScheduleRequest,
  validateTrigger,
  validateUpdateScheduleRequest,
  type QuotaPacedPreflightHook,
} from '../src/scheduler/index.js';

function makeQuota(overrides?: Partial<{
  agyGeminiFive: number | null;
  agyGeminiWeek: number | null;
  agyGeminiFiveResets?: string;
  agyClaudeFive: number | null;
  agyClaudeWeek: number | null;
  agyClaudeFiveResets?: string;
  claudeFive: number | null;
  claudeWeek: number | null;
  claudeFiveResets?: string;
}>): QuotaResponse {
  const updatedAt = '2026-12-14T10:00:00Z';
  return {
    agy: {
      fiveHourRemaining: overrides?.agyGeminiFive ?? 0,
      weeklyRemaining: overrides?.agyGeminiWeek ?? 0,
      ...(overrides?.agyGeminiFiveResets ? { fiveHourResets: overrides.agyGeminiFiveResets } : {}),
      secondary: {
        label: 'Claude',
        fiveHourRemaining: overrides?.agyClaudeFive ?? 0,
        weeklyRemaining: overrides?.agyClaudeWeek ?? 0,
        ...(overrides?.agyClaudeFiveResets ? { fiveHourResets: overrides.agyClaudeFiveResets } : {}),
      },
      updatedAt,
    },
    claude: {
      fiveHourRemaining: overrides?.claudeFive ?? 80,
      weeklyRemaining: overrides?.claudeWeek ?? 90,
      ...(overrides?.claudeFiveResets ? { fiveHourResets: overrides.claudeFiveResets } : {}),
      updatedAt,
    },
  };
}

describe('quota_paced validation', () => {
  it('accepts valid minimal and full configurations', () => {
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
      }).ok,
    ).toBe(true);

    const full = validateTrigger({
      kind: 'quota_paced',
      buckets: [
        { bucket: 'claude', enabled: true, priority: 2, maxConcurrent: 2, model: 'claude-sonnet-4', effort: 'high' },
        { bucket: 'agy:gemini', enabled: true, priority: 1, maxConcurrent: 1, model: 'gemini-2.5-pro' },
        { bucket: 'agy:claude', enabled: false },
      ],
      timezone: 'Europe/Rome',
      windows: [
        {
          name: 'Off-peak',
          days: [1, 2, 3, 4, 5],
          startTime: '22:00',
          endTime: '08:00',
          minFiveHourPct: 10,
          minWeeklyPct: 5,
          allowRun: true,
          allowExpiringSurplus: true,
          expiringThresholdMs: 3_600_000,
          maxDurationMs: 2_700_000,
        },
      ],
      minDurationMs: 5 * 60_000,
      maxDurationMs: 60 * 60_000,
      gracePeriodMs: 3 * 60_000,
      maxConcurrentGlobal: 2,
    });
    expect(full.ok).toBe(true);
  });

  it('rejects invalid buckets, duplicates, and agy concurrency > 1', () => {
    expect(validateTrigger({ kind: 'quota_paced', buckets: [] }).ok).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'unknown' }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }, { bucket: 'claude' }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini', maxConcurrent: 2 }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:claude', maxConcurrent: 2 }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', priority: 0 }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', priority: 101 }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', model: '--bad' }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', effort: '   ' }],
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', effort: 'ultra' }],
      }).ok,
    ).toBe(false);
    expect(
      validateCreateScheduleRequest({
        name: 'Bad action kind',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: { kind: 'shell', cwd: '/tmp', command: 'echo hi' },
      }).ok,
    ).toBe(false);
    expect(
      validateCreateScheduleRequest({
        name: 'Bad follow_up action',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: { kind: 'follow_up', sessionId: 's1', prompt: 'hi' },
      }).ok,
    ).toBe(false);
    expect(
      validateUpdateScheduleRequest({
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: { kind: 'shell', cwd: '/tmp', command: 'echo hi' },
      }).ok,
    ).toBe(false);
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', enabled: 'yes' }],
      }).ok,
    ).toBe(false);
  });

  it('rejects invalid timezone, windows, durations, gracePeriodMs, and maxConcurrentGlobal', () => {
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        timezone: 'Mars/Phobos',
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        windows: [{ startTime: '25:00', endTime: '08:00', minFiveHourPct: 10 }],
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        windows: [{ startTime: '09:00', endTime: '17:00', minFiveHourPct: 10, days: [1, 1] }],
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        windows: [{ startTime: '09:00', endTime: '17:00', minFiveHourPct: 10, expiringThresholdMs: 30_000 }],
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        windows: [{ startTime: '09:00', endTime: '17:00', minFiveHourPct: 10, name: 'x'.repeat(81) }],
      }).ok,
    ).toBe(false);

    // Default minDurationMs is 10m; maxDurationMs 5m must be rejected.
    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxDurationMs: 5 * 60_000,
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        minDurationMs: 20 * 60_000,
        maxDurationMs: 15 * 60_000,
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        gracePeriodMs: 5_000,
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxConcurrentGlobal: 0,
      }).ok,
    ).toBe(false);

    expect(
      validateTrigger({
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxConcurrentGlobal: 11,
      }).ok,
    ).toBe(false);
  });
});

describe('SchedulerService quota_paced integration', () => {
  let tmpDir: string;
  let repoA: string;
  let repoB: string;
  let storePath: string;
  let currentTimeMs: number;
  let notifications: NotificationStore;
  let eventHooks: Set<SessionEventHook>;
  let removedHooks: Set<(id: string) => void>;
  let sessionCounter: number;
  let runningAgents: Set<AgentType>;
  let sessionManager: {
    createSession: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    queueOrSend: ReturnType<typeof vi.fn>;
    getSessionCwd: ReturnType<typeof vi.fn>;
    addEventHook: ReturnType<typeof vi.fn>;
    addSessionRemovedHook: ReturnType<typeof vi.fn>;
    cancelTurn: ReturnType<typeof vi.fn>;
    hasRunningAgent: ReturnType<typeof vi.fn>;
    retireSessionProcess: ReturnType<typeof vi.fn>;
  };
  let quotaState: QuotaResponse;
  let getQuota: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    currentTimeMs = Date.parse('2026-12-14T10:00:00Z');
    vi.setSystemTime(currentTimeMs);

    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-paced-')));
    repoA = path.join(tmpDir, 'repo-a');
    repoB = path.join(tmpDir, 'repo-b');
    await fs.mkdir(repoA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });
    storePath = path.join(tmpDir, 'schedules.json');
    notifications = new NotificationStore();
    eventHooks = new Set();
    removedHooks = new Set();
    sessionCounter = 0;
    runningAgents = new Set();

    sessionManager = {
      createSession: vi.fn(async () => {
        sessionCounter += 1;
        return { sessionId: `sess-${sessionCounter}` } as CreateSessionResponse;
      }),
      sendMessage: vi.fn(),
      queueOrSend: vi.fn(() => ({ outcome: 'sent' as const, queue: [] })),
      getSessionCwd: vi.fn(() => repoA),
      addEventHook: vi.fn((hook: SessionEventHook) => {
        eventHooks.add(hook);
        return () => eventHooks.delete(hook);
      }),
      addSessionRemovedHook: vi.fn((hook: (id: string) => void) => {
        removedHooks.add(hook);
        return () => removedHooks.delete(hook);
      }),
      cancelTurn: vi.fn((sessionId: string) => {
        // Match real SessionManager.cancelTurn: synchronously emits status_change: 'idle'.
        emitSessionEvent(sessionId, 'claude', { type: 'status_change', status: 'idle' });
        return true;
      }),
      hasRunningAgent: vi.fn((agent: AgentType) => runningAgents.has(agent)),
      retireSessionProcess: vi.fn(() => true),
    };

    quotaState = makeQuota();
    getQuota = vi.fn(async () => quotaState);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function emitSessionEvent(sessionId: string, agent: AgentType, event: StreamEventPayload) {
    for (const hook of [...eventHooks]) {
      hook({ sessionId, agent, cwd: repoA, lastAssistantText: '', rewinding: false }, event);
    }
  }

  function createService(opts?: { preflight?: QuotaPacedPreflightHook }) {
    return new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota },
      sessionManager,
      notificationStore: notifications,
      preflight: opts?.preflight,
    });
  }

  it('dispatches winning bucket with overridden agent/model/effort, persists telemetry, and stays recurring', async () => {
    quotaState = makeQuota({
      agyGeminiFive: 90,
      agyGeminiWeek: 95,
      claudeFive: 40,
      claudeWeek: 50,
    });

    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Auto PR worker',
      trigger: {
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', model: 'claude-sonnet-4', effort: 'medium' },
          { bucket: 'agy:gemini', model: 'gemini-2.5-pro', effort: 'high' },
        ],
        maxDurationMs: 30 * 60_000,
      },
      action: {
        kind: 'new_session',
        cwd: repoA,
        agent: 'claude',
        prompt: 'Work on next issue',
        permissionMode: 'auto',
      },
    });

    expect(job.status).toBe('waiting_quota');

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'agy',
        model: 'gemini-2.5-pro',
        effort: 'high',
        cwd: repoA,
      }),
    );

    const runs = svc.getRuns(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('running');
    expect(runs[0].selectedBucket).toBe('agy:gemini');
    expect(runs[0].computedMaxDurationMs).toBe(30 * 60_000);
    expect(runs[0].decisionSummary).toContain('agy:gemini');
    expect(runs[0].decisionSummary).toContain('5h 90%');
    expect(runs[0].decisionSummary).toContain('wk 95%');
    expect(runs[0].decision?.selectedBucket).toBe('agy:gemini');

    // Verify persistence preserves decision and quota_paced fields.
    const reloaded = new ScheduleStore(storePath).load();
    expect(reloaded.runs[job.id][0].selectedBucket).toBe('agy:gemini');
    expect(reloaded.jobs[0].quotaStatus?.decision?.selectedBucket).toBe('agy:gemini');
    expect(reloaded.jobs[0].quotaStatus?.checkedAt).toBeDefined();
    expect(reloaded.jobs[0].quotaStatus?.reason).toBeTruthy();

    // Finish session via real turn_complete event -> returns to waiting_quota (recurring).
    emitSessionEvent('sess-1', 'agy', { type: 'turn_complete' });

    const after = svc.getJob(job.id)!;
    expect(after.status).toBe('waiting_quota');
    expect(svc.getRuns(job.id)[0].status).toBe('completed');
    expect(svc.getRuns(job.id)[0].completedAt).toBeDefined();
    expect(eventHooks.size).toBe(0);

    svc.stop();
  });

  it('enforces same-repo cwd lock, cross-bucket agy exclusion, and wakes waiting job on finish', async () => {
    quotaState = makeQuota({
      agyGeminiFive: 85,
      agyGeminiWeek: 90,
      agyClaudeFive: 80,
      agyClaudeWeek: 90,
      claudeFive: 70,
      claudeWeek: 80,
    });

    const svc = createService();
    svc.start();

    // createJob unshifts, so create in reverse order so jobAgy is evaluated first.
    const jobClaudeOtherRepo = await svc.createJob({
      name: 'Claude repo B',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoB, agent: 'claude', prompt: 'task 4' },
    });

    const jobAgyClaudeOtherRepo = await svc.createJob({
      name: 'AGY Claude repo B',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:claude', model: 'claude-sonnet-4' }],
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoB, agent: 'agy', prompt: 'task 3' },
    });

    const jobSameRepo = await svc.createJob({
      name: 'Claude same repo A',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'task 2' },
    });

    const jobAgy = await svc.createJob({
      name: 'AGY repo A',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini', model: 'gemini-2.5-pro' }],
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'agy', prompt: 'task 1' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    // Verify jobAgy runs, jobSameRepo blocked by cwd, jobAgyClaudeOtherRepo blocked by agyBusy,
    // and jobClaudeOtherRepo allowed in parallel with agy:gemini!
    expect(svc.getJob(jobAgy.id)!.status).toBe('running');
    expect(svc.getJob(jobSameRepo.id)!.status).toBe('waiting_quota');
    expect(svc.getJob(jobSameRepo.id)!.quotaStatus?.reason).toContain('this repository');
    expect(svc.getJob(jobSameRepo.id)!.quotaStatus?.decision?.nextWakeupReason).toBe('concurrency_wait');
    expect(svc.getJob(jobAgyClaudeOtherRepo.id)!.status).toBe('waiting_quota');
    expect(svc.getJob(jobClaudeOtherRepo.id)!.status).toBe('running');
    expect(sessionManager.createSession).toHaveBeenCalledTimes(2);

    // Deplete agy:gemini so jobAgy won't immediately starve jobSameRepo when recurring wakeup fires.
    // Finish both active sessions -> automatic wakeup immediately launches waiting jobs!
    quotaState = makeQuota({
      agyGeminiFive: 0,
      agyGeminiWeek: 0,
      agyClaudeFive: 80,
      agyClaudeWeek: 90,
      claudeFive: 70,
      claudeWeek: 80,
    });
    // Pause jobClaudeOtherRepo so jobSameRepo (claude, repoA) gets the claude slot without starvation.
    emitSessionEvent('sess-1', 'agy', { type: 'turn_complete' });
    emitSessionEvent('sess-2', 'claude', { type: 'turn_complete' });
    svc.pauseJob(jobClaudeOtherRepo.id);

    // Immediate re-poll timer is scheduled at 0ms -> advancing 0ms triggers wakeup.
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();

    expect(sessionManager.createSession).toHaveBeenCalledTimes(4);
    expect(svc.getJob(jobSameRepo.id)!.status).toBe('running');
    expect(svc.getJob(jobAgyClaudeOtherRepo.id)!.status).toBe('running');

    svc.stop();
  });

  it('sends wrap-up at computedMaxDurationMs and hard stops after gracePeriodMs', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Timed job',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 10 * 60_000,
        gracePeriodMs: 60_000,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(svc.getJob(job.id)!.status).toBe('running');

    // Advance to duration cap -> wrap-up sent, not stopped yet.
    currentTimeMs += 10 * 60_000;
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(sessionManager.queueOrSend).toHaveBeenCalledWith(
      'sess-1',
      QUOTA_PACED_WRAP_UP_PROMPT,
      undefined,
      'scheduler',
    );
    expect(sessionManager.cancelTurn).not.toHaveBeenCalled();
    expect(svc.getRuns(job.id)[0].wrapUpSentAt).toBeDefined();

    // Advance past gracePeriodMs -> hard stop triggered.
    currentTimeMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sessionManager.cancelTurn).toHaveBeenCalledWith('sess-1');
    const finishedRun = svc.getRuns(job.id)[0];
    expect(finishedRun.status).toBe('failed');
    expect(finishedRun.timedOut).toBe(true);
    expect(svc.getJob(job.id)!.status).toBe('waiting_quota');

    svc.stop();
  });

  it('skips hard stop if session finishes during grace period', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Graceful job',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 10 * 60_000,
        gracePeriodMs: 60_000,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    currentTimeMs += 10 * 60_000;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sessionManager.queueOrSend).toHaveBeenCalledTimes(1);

    // Finish cleanly during grace period via turn_complete.
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getRuns(job.id)[0].status).toBe('completed');
    expect(svc.getRuns(job.id)[0].timedOut).toBeUndefined();

    // Advancing past gracePeriodMs must NOT call cancelTurn.
    currentTimeMs += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sessionManager.cancelTurn).not.toHaveBeenCalled();

    svc.stop();
  });

  it('defers without launching session when preflight hook returns ok: false', async () => {
    const preflight = vi.fn(async () => ({
      ok: false as const,
      reason: 'No open eligible issues',
      nextWakeupMs: 120_000,
    }));
    const svc = createService({ preflight });
    svc.start();

    const job = await svc.createJob({
      name: 'Preflight gated',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'work' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(preflight).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    const after = svc.getJob(job.id)!;
    expect(after.status).toBe('waiting_quota');
    expect(after.quotaStatus?.reason).toBe('No open eligible issues');
    expect(after.nextRunAt).toBe(new Date(currentTimeMs + 120_000).toISOString());

    svc.stop();
  });

  it('waits for queued wrap-up turn before marking run completed', async () => {
    sessionManager.queueOrSend.mockReturnValue({ outcome: 'queued', queue: [] });
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Queued wrap-up job',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 10 * 60_000,
        gracePeriodMs: 60_000,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    currentTimeMs += 10 * 60_000;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(sessionManager.queueOrSend).toHaveBeenCalledTimes(1);

    // Intermediate turn_complete before queued wrap-up dispatches must not finalize run.
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getRuns(job.id)[0].status).toBe('running');

    // Wrap-up starts running, then finishes turn_complete -> completes cleanly.
    emitSessionEvent('sess-1', 'claude', { type: 'status_change', status: 'running' });
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getRuns(job.id)[0].status).toBe('completed');
    expect(sessionManager.cancelTurn).not.toHaveBeenCalled();

    svc.stop();
  });

  describe('runs that continue after turn_complete', () => {
    let pendingWork: Set<string>;
    let pendingFollowUp: Set<string>;
    let abortHandoff: ReturnType<typeof vi.fn>;

    async function startRun() {
      pendingWork = new Set();
      pendingFollowUp = new Set();
      abortHandoff = vi.fn();
      const svc = new SchedulerService({
        storePath,
        now: () => currentTimeMs,
        quotaService: { getQuota },
        sessionManager: { ...sessionManager, hasPendingWork: (id) => pendingWork.has(id) },
        hasPendingFollowUp: (id) => pendingFollowUp.has(id),
        abortHandoff,
        notificationStore: notifications,
      });
      svc.start();
      const job = await svc.createJob({
        name: 'Continuing job',
        trigger: {
          kind: 'quota_paced',
          buckets: [{ bucket: 'claude' }],
          minDurationMs: 10 * 60_000,
          maxDurationMs: 10 * 60_000,
          gracePeriodMs: 60_000,
        },
        action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
      });
      await svc.pollQuotaNow();
      await svc.waitForIdle();
      return { svc, job };
    }

    async function advance(ms: number) {
      currentTimeMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
    }

    function completeHandoff(from: string, to: string) {
      pendingWork.add(to);
      emitSessionEvent(from, 'claude', {
        type: 'handoff_completed',
        newSessionId: to,
        notePath: '/tmp/handoff.md',
        agent: 'claude',
      });
      pendingFollowUp.delete(from);
    }

    it('follows a handoff to the new chat instead of launching another run', async () => {
      const { svc, job } = await startRun();
      await advance(9 * 60_000);
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      expect(svc.getRuns(job.id)[0].status).toBe('running');

      completeHandoff('sess-1', 'handoff-1');
      expect(svc.getRuns(job.id)[0]).toMatchObject({ status: 'running', sessionId: 'handoff-1' });

      // The new chat gets its own time budget, and nothing else starts meanwhile.
      await advance(9 * 60_000);
      await svc.pollQuotaNow();
      await svc.waitForIdle();
      expect(sessionManager.queueOrSend).not.toHaveBeenCalled();
      expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

      await advance(60_000);
      expect(sessionManager.queueOrSend).toHaveBeenCalledWith('handoff-1', expect.any(String), undefined, 'scheduler');

      pendingWork.delete('handoff-1');
      emitSessionEvent('handoff-1', 'claude', { type: 'turn_complete' });
      expect(svc.getRuns(job.id)[0].status).toBe('completed');
      svc.stop();
    });

    it('does not extend the grace period when the handoff follows the wrap-up', async () => {
      const { svc, job } = await startRun();
      await advance(10 * 60_000);
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      completeHandoff('sess-1', 'handoff-1');
      // The new chat is told to wrap up too.
      expect(sessionManager.queueOrSend).toHaveBeenLastCalledWith('handoff-1', expect.any(String), undefined, 'scheduler');
      await advance(60_000);
      expect(sessionManager.cancelTurn).toHaveBeenCalledWith('handoff-1');
      expect(svc.getRuns(job.id)[0]).toMatchObject({ status: 'failed', timedOut: true });
      svc.stop();
    });

    it('does not wrap up a chat that is handing off, and stops what still runs in it', async () => {
      const { svc, job } = await startRun();
      await advance(10 * 60_000 - 100);
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await advance(1_000);
      expect(sessionManager.queueOrSend).not.toHaveBeenCalled();
      pendingWork.add('sess-1');
      completeHandoff('sess-1', 'handoff-1');
      expect(sessionManager.cancelTurn).toHaveBeenCalledWith('sess-1');
      expect(svc.getRuns(job.id)[0]).toMatchObject({ status: 'running', sessionId: 'handoff-1' });
      svc.stop();
    });

    it('stops a handed-off chat whose old background task blocks a normal retire', async () => {
      const { svc } = await startRun();
      expect(svc.stopsChatOnHandoff('sess-1')).toBe(true);
      sessionManager.retireSessionProcess.mockReturnValueOnce(false);
      completeHandoff('sess-1', 'handoff-1');
      expect(sessionManager.cancelTurn).toHaveBeenCalledWith('sess-1');
      expect(svc.stopsChatOnHandoff('sess-1')).toBe(false);
      expect(svc.stopsChatOnHandoff('handoff-1')).toBe(true);
      svc.stop();
    });

    it('keeps the run open while a handoff waits, and completes it when the wrap-up time is over', async () => {
      const { svc, job } = await startRun();
      abortHandoff.mockImplementation((id: string) => pendingFollowUp.delete(id));
      await advance(10 * 60_000);
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await advance(30_000);
      expect(svc.getRuns(job.id)[0].status).toBe('running');
      pendingWork.add('sess-1');
      await advance(30_000);
      expect(sessionManager.cancelTurn).toHaveBeenCalledWith('sess-1');
      expect(svc.getRuns(job.id)[0].status).toBe('completed');
      svc.stop();
    });

    it('aborts the handoff when the job is paused', async () => {
      const { svc, job } = await startRun();
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await svc.pauseJob(job.id);
      expect(abortHandoff).toHaveBeenCalledWith('sess-1');
      svc.stop();
    });

    it('reports a wrapped-up run as completed when only background work is left', async () => {
      const { svc, job } = await startRun();
      await advance(10 * 60_000);
      pendingWork.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await advance(60_000);
      expect(sessionManager.cancelTurn).toHaveBeenCalledWith('sess-1');
      expect(svc.getRuns(job.id)[0].status).toBe('completed');
      expect(svc.getRuns(job.id)[0].timedOut).toBeUndefined();
      svc.stop();
    });

    it('completes the run when the handoff fails', async () => {
      const { svc, job } = await startRun();
      pendingFollowUp.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await advance(1_000);
      expect(svc.getRuns(job.id)[0].status).toBe('running');
      pendingFollowUp.delete('sess-1');
      await advance(1_000);
      expect(svc.getRuns(job.id)[0].status).toBe('completed');
      svc.stop();
    });

    it('waits for background agents and the turn they resume', async () => {
      const { svc, job } = await startRun();
      pendingWork.add('sess-1');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      await advance(5_000);
      pendingWork.delete('sess-1');
      await advance(1_000);
      expect(svc.getRuns(job.id)[0].status).toBe('running');

      emitSessionEvent('sess-1', 'claude', { type: 'status_change', status: 'running' });
      await advance(30_000);
      expect(svc.getRuns(job.id)[0].status).toBe('running');
      emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
      expect(svc.getRuns(job.id)[0].status).toBe('completed');
      svc.stop();
    });
  });

  it('respects external running agy session via hasRunningAgent', async () => {
    runningAgents.add('agy');
    quotaState = makeQuota({ agyGeminiFive: 90, agyGeminiWeek: 90, claudeFive: 0, claudeWeek: 0 });
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'AGY blocked by user session',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini', model: 'gemini-2.5-pro' }],
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'agy', prompt: 'work' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(svc.getJob(job.id)!.status).toBe('waiting_quota');
    expect(svc.getJob(job.id)!.quotaStatus?.decision?.nextWakeupReason).toBe('concurrency_wait');

    svc.stop();
  });

  it('clears timers and hooks cleanly on pauseJob, deleteJob, and stop', async () => {
    const svc = createService();
    svc.start();

    const jobPause = await svc.createJob({
      name: 'Pause test',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', maxConcurrent: 2 }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 10 * 60_000,
        gracePeriodMs: 60_000,
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });
    const jobDelete = await svc.createJob({
      name: 'Delete test',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', maxConcurrent: 2 }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 10 * 60_000,
        gracePeriodMs: 60_000,
        maxConcurrentGlobal: 2,
      },
      action: { kind: 'new_session', cwd: repoB, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    // jobDelete was unshifted ahead of jobPause so it launched first; launch jobPause manually.
    if (svc.getJob(jobPause.id)!.status !== 'running') {
      await svc.runNow(jobPause.id);
      await svc.waitForIdle();
    } else if (svc.getJob(jobDelete.id)!.status !== 'running') {
      await svc.runNow(jobDelete.id);
      await svc.waitForIdle();
    }

    expect(eventHooks.size).toBe(2);
    svc.pauseJob(jobPause.id);
    expect(sessionManager.cancelTurn).toHaveBeenCalledTimes(1);
    expect(eventHooks.size).toBe(1);
    expect(svc.getJob(jobPause.id)!.status).toBe('paused');
    expect(svc.getRuns(jobPause.id)[0].status).toBe('cancelled');

    svc.deleteJob(jobDelete.id);
    expect(sessionManager.cancelTurn).toHaveBeenCalledTimes(2);
    expect(eventHooks.size).toBe(0);

    sessionManager.cancelTurn.mockClear();
    currentTimeMs += 20 * 60_000;
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(sessionManager.queueOrSend).not.toHaveBeenCalled();
    expect(sessionManager.cancelTurn).not.toHaveBeenCalled();

    svc.stop();
  });

  it('runNow respects repo and agy locks and runs on demand with manual summary', async () => {
    quotaState = makeQuota({ agyGeminiFive: 0, agyGeminiWeek: 0, claudeFive: 0, claudeWeek: 0 });
    const svc = createService();
    svc.start();

    const jobA = await svc.createJob({
      name: 'Manual AGY A',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini', model: 'gemini-2.5-pro' }],
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'agy', prompt: 'a' },
    });
    const jobSameRepo = await svc.createJob({
      name: 'Same repo',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'b' },
    });
    const jobOtherAgy = await svc.createJob({
      name: 'Other AGY',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:claude', model: 'claude-sonnet-4' }],
      },
      action: { kind: 'new_session', cwd: repoB, agent: 'agy', prompt: 'c' },
    });

    const run = await svc.runNow(jobA.id);
    await svc.waitForIdle();
    expect(run.selectedBucket).toBe('agy:gemini');
    expect(run.decisionSummary).toMatch(/^manual:/);

    await expect(svc.runNow(jobA.id)).rejects.toThrow(ScheduleBusyError);
    await expect(svc.runNow(jobSameRepo.id)).rejects.toThrow(ScheduleBusyError);
    await expect(svc.runNow(jobOtherAgy.id)).rejects.toThrow(ScheduleBusyError);

    svc.stop();
  });

  it('never launches an agy bucket with a mismatched model (scheduled, run-now, fallback)', async () => {
    quotaState = makeQuota({ agyClaudeFive: 100, agyClaudeWeek: 100 });
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'No model',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'agy:claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'agy', prompt: 'a' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(svc.getJob(job.id)!.quotaStatus?.decision?.candidates[0].reason).toMatch(
      /Set a Claude model/,
    );
    // Run-now with a quota snapshot available.
    await expect(svc.runNow(job.id)).rejects.toThrow(/Set a Claude model/);
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    svc.stop();

    // Run-now through the fallback path (no quota snapshot yet).
    const fresh = createService();
    fresh.start();
    await expect(fresh.runNow(job.id)).rejects.toThrow(/Set a Claude model/);
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    fresh.stop();
  });

  it('recovers persisted running quota_paced job back to waiting_quota on start', async () => {
    const store = new ScheduleStore(storePath);
    store.save({
      version: 1,
      jobs: [
        {
          id: 'job-stale',
          name: 'Stale paced',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'go' },
          missedPolicy: 'skip',
          status: 'running',
          createdAt: '2026-12-14T09:00:00Z',
          updatedAt: '2026-12-14T09:00:00Z',
          runCount: 1,
        },
      ],
      runs: {
        'job-stale': [
          {
            id: 'run-stale',
            jobId: 'job-stale',
            status: 'running',
            triggeredAt: '2026-12-14T09:00:00Z',
            triggerReason: 'quota_paced',
          },
        ],
      },
      quotaWaitMeta: {},
    });

    const svc = createService();
    svc.start();

    expect(svc.getJob('job-stale')!.status).toBe('waiting_quota');
    expect(svc.getRuns('job-stale')[0].status).toBe('failed');
    expect(svc.getRuns('job-stale')[0].error).toBe('Interrupted by daemon restart');

    svc.stop();
  });

  it('marks run failed on crash/interrupt (status_change idle + turn_interrupted) and applies cooldown backoff', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Crash job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    emitSessionEvent('sess-1', 'claude', { type: 'status_change', status: 'idle' });
    emitSessionEvent('sess-1', 'claude', { type: 'turn_interrupted', reason: 'process_exit', at: new Date(currentTimeMs).toISOString() });

    expect(svc.getRuns(job.id)[0].status).toBe('failed');
    const afterCrash = svc.getJob(job.id)!;
    expect(afterCrash.status).toBe('waiting_quota');
    expect(afterCrash.nextRunAt).toBe(new Date(currentTimeMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString());

    // Immediate re-poll must NOT relaunch during cooldown.
    await svc.pollQuotaNow();
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    // After cooldown expires, job may launch again.
    currentTimeMs += QUOTA_PACED_CONCURRENCY_WAIT_MS;
    await vi.advanceTimersByTimeAsync(QUOTA_PACED_CONCURRENCY_WAIT_MS);
    await svc.waitForIdle();
    expect(sessionManager.createSession).toHaveBeenCalledTimes(2);

    svc.stop();
  });

  it('handles throwing preflight without aborting other jobs, and respects pause mid-preflight', async () => {
    let svc!: SchedulerService;
    let firstJobId = '';
    let secondJobId = '';
    const preflight: QuotaPacedPreflightHook = vi.fn(async ({ job }) => {
      if (job.id === firstJobId) {
        throw new Error('gh CLI unavailable');
      }
      if (job.id === secondJobId) {
        svc.pauseJob(secondJobId);
        return { ok: true };
      }
      return { ok: true };
    });

    svc = createService({ preflight });
    svc.start();

    const third = await svc.createJob({
      name: 'Healthy job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoB, agent: 'claude', prompt: 'ok' },
    });
    const second = await svc.createJob({
      name: 'Paused mid-preflight',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'pause' },
    });
    const first = await svc.createJob({
      name: 'Throwing preflight',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'boom' },
    });
    firstJobId = first.id;
    secondJobId = second.id;

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(svc.getJob(first.id)!.status).toBe('waiting_quota');
    expect(svc.getJob(first.id)!.quotaStatus?.reason).toContain('gh CLI unavailable');
    expect(svc.getJob(second.id)!.status).toBe('paused');
    expect(svc.getJob(third.id)!.status).toBe('running');
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    svc.stop();
  });

  it('restores paused status when manual runNow finishes on a paused quota_paced job', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Paused manual',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'manual' },
    });
    svc.pauseJob(job.id);
    expect(svc.getJob(job.id)!.status).toBe('paused');

    await svc.runNow(job.id);
    await svc.waitForIdle();
    expect(svc.getJob(job.id)!.status).toBe('running');

    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getRuns(job.id)[0].status).toBe('completed');
    expect(svc.getJob(job.id)!.status).toBe('paused');

    svc.stop();
  });

  it('rejects updating an existing quota_paced job to a non-new_session action or vice versa', async () => {
    const svc = createService();
    svc.start();

    const paced = await svc.createJob({
      name: 'Paced',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'go' },
    });
    await expect(
      svc.updateJob(paced.id, {
        action: { kind: 'shell', cwd: repoA, command: 'echo hi' },
      }),
    ).rejects.toThrow(ScheduleValidationError);

    const shellJob = await svc.createJob({
      name: 'Shell',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'shell', cwd: repoA, command: 'echo hi' },
    });
    await expect(
      svc.updateJob(shellJob.id, {
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      }),
    ).rejects.toThrow(ScheduleValidationError);

    svc.stop();
  });

  it('retires spawned session process immediately when a quota_paced run completes', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Retire job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(sessionManager.retireSessionProcess).not.toHaveBeenCalled();

    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getRuns(job.id)[0].status).toBe('completed');
    expect(sessionManager.retireSessionProcess).toHaveBeenCalledWith(
      'sess-1',
      'scheduled run finished',
    );

    svc.stop();
  });

  it('applies normal 60s cooldown after >=2m completion without polling quota early', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Normal run job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    currentTimeMs += QUOTA_PACED_SHORT_RUN_THRESHOLD_MS;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });

    const after = svc.getJob(job.id)!;
    const expectedNextIso = new Date(currentTimeMs + QUOTA_PACED_COMPLETED_COOLDOWN_MS).toISOString();
    expect(after.status).toBe('waiting_quota');
    expect(after.nextRunAt).toBe(expectedNextIso);
    expect(after.quotaStatus?.nextCheckAt).toBe(expectedNextIso);

    await svc.pollQuotaNow();
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    currentTimeMs += QUOTA_PACED_COMPLETED_COOLDOWN_MS;
    vi.setSystemTime(currentTimeMs);
    await vi.advanceTimersByTimeAsync(QUOTA_PACED_COMPLETED_COOLDOWN_MS);
    await svc.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(2);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(2);

    svc.stop();
  });

  it('applies exponential backoff for consecutive short runs (<2m), caps at 60m, and resets on >=2m run, resumeJob, or runNow', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Short run job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    const expectedDelays = [2, 4, 8, 16, 32, 60, 60].map((m) =>
      Math.min(QUOTA_PACED_MAX_BACKOFF_MS, m * 60_000),
    );
    let sessIdx = 0;

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    for (const delay of expectedDelays) {
      sessIdx += 1;
      const quotaCallsBefore = getQuota.mock.calls.length;

      currentTimeMs += 30_000;
      vi.setSystemTime(currentTimeMs);
      emitSessionEvent(`sess-${sessIdx}`, 'claude', { type: 'turn_complete' });

      expect(svc.getJob(job.id)!.nextRunAt).toBe(new Date(currentTimeMs + delay).toISOString());

      // Polling during cooldown must NOT call getQuota or re-launch.
      await svc.pollQuotaNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(getQuota).toHaveBeenCalledTimes(quotaCallsBefore);
      expect(sessionManager.createSession).toHaveBeenCalledTimes(sessIdx);

      // Advance past cooldown -> timer automatically launches next run.
      currentTimeMs += delay;
      vi.setSystemTime(currentTimeMs);
      await vi.advanceTimersByTimeAsync(delay);
      await svc.waitForIdle();
      expect(sessionManager.createSession).toHaveBeenCalledTimes(sessIdx + 1);
    }

    // Normal (>= 2m) run resets the short-run streak.
    sessIdx += 1;
    currentTimeMs += QUOTA_PACED_SHORT_RUN_THRESHOLD_MS;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent(`sess-${sessIdx}`, 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_COMPLETED_COOLDOWN_MS).toISOString(),
    );

    // Advance cooldown, run two short runs (2m -> 4m), then reset with resumeJob.
    currentTimeMs += QUOTA_PACED_COMPLETED_COOLDOWN_MS;
    vi.setSystemTime(currentTimeMs);
    await vi.advanceTimersByTimeAsync(QUOTA_PACED_COMPLETED_COOLDOWN_MS);
    await svc.waitForIdle();
    sessIdx += 1;
    currentTimeMs += 20_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent(`sess-${sessIdx}`, 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS).toISOString(),
    );

    svc.pauseJob(job.id);
    await svc.resumeJob(job.id);
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    sessIdx += 1;
    currentTimeMs += 20_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent(`sess-${sessIdx}`, 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS).toISOString(),
    );

    // Manual runNow also resets the short-run streak.
    await svc.runNow(job.id);
    await svc.waitForIdle();
    sessIdx += 1;
    currentTimeMs += 20_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent(`sess-${sessIdx}`, 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS).toISOString(),
    );

    svc.stop();
  });

  it('applies exponential backoff for consecutive failed runs (1m -> 2m -> 4m)', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Failing job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    const expected = [
      QUOTA_PACED_CONCURRENCY_WAIT_MS,
      QUOTA_PACED_CONCURRENCY_WAIT_MS * 2,
      QUOTA_PACED_CONCURRENCY_WAIT_MS * 4,
    ];
    for (let i = 0; i < expected.length; i += 1) {
      if (i === 0) {
        await svc.pollQuotaNow();
        await svc.waitForIdle();
      }
      expect(sessionManager.createSession).toHaveBeenCalledTimes(i + 1);
      emitSessionEvent(`sess-${i + 1}`, 'claude', { type: 'status_change', status: 'idle' });
      emitSessionEvent(`sess-${i + 1}`, 'claude', {
        type: 'turn_interrupted',
        reason: 'process_exit',
        at: new Date(currentTimeMs).toISOString(),
      });
      expect(svc.getJob(job.id)!.nextRunAt).toBe(new Date(currentTimeMs + expected[i]).toISOString());

      currentTimeMs += expected[i];
      vi.setSystemTime(currentTimeMs);
      await vi.advanceTimersByTimeAsync(expected[i]);
      await svc.waitForIdle();
    }

    svc.stop();
  });

  it('wakes waiting Job B immediately at 0ms when Job A finishes and enters cooldown', async () => {
    const svc = createService();
    svc.start();

    // createJob unshifts: create B first so A evaluates first.
    const jobB = await svc.createJob({
      name: 'Job B',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }], maxConcurrentGlobal: 2 },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'b' },
    });
    const jobA = await svc.createJob({
      name: 'Job A',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }], maxConcurrentGlobal: 2 },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'a' },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(svc.getJob(jobA.id)!.status).toBe('running');
    expect(svc.getJob(jobB.id)!.status).toBe('waiting_quota');

    // Job A finishes quickly (enters 2m cooldown). Job B is NOT in cooldown and must start at 0ms.
    currentTimeMs += 25_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getJob(jobA.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS).toISOString(),
    );

    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    expect(svc.getJob(jobB.id)!.status).toBe('running');
    expect(svc.getJob(jobA.id)!.status).toBe('waiting_quota');
    expect(sessionManager.createSession).toHaveBeenCalledTimes(2);

    svc.stop();
  });

  it('persists quota_paced cooldown and streaks across restart without polling early, and discards expired cooldowns', async () => {
    const svc1 = createService();
    svc1.start();

    const job = await svc1.createJob({
      name: 'Persisted backoff job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svc1.pollQuotaNow();
    await svc1.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    // First short run -> 2m cooldown, shortRunStreak = 1.
    currentTimeMs += 20_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    const firstCooldownUntil = currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS;
    expect(svc1.getJob(job.id)!.nextRunAt).toBe(new Date(firstCooldownUntil).toISOString());
    svc1.stop();

    // Reload during active backoff: must NOT call getQuota or relaunch immediately.
    getQuota.mockClear();
    sessionManager.createSession.mockClear();
    const svc2 = createService();
    svc2.start();
    await vi.advanceTimersByTimeAsync(0);
    await svc2.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(0);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(0);
    expect(svc2.getJob(job.id)!.nextRunAt).toBe(new Date(firstCooldownUntil).toISOString());

    // Advance past cooldown -> polls, runs, and a second short run escalates to 4m (streak preserved).
    currentTimeMs = firstCooldownUntil;
    vi.setSystemTime(currentTimeMs);
    await vi.advanceTimersByTimeAsync(QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS);
    await svc2.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    currentTimeMs += 15_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-2', 'claude', { type: 'turn_complete' });
    const secondCooldownMs = QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS * 2;
    expect(svc2.getJob(job.id)!.nextRunAt).toBe(new Date(currentTimeMs + secondCooldownMs).toISOString());
    svc2.stop();

    // Reload AFTER cooldown expired: discards expired cooldown and polls immediately while keeping streak=2.
    currentTimeMs += secondCooldownMs + 1_000;
    vi.setSystemTime(currentTimeMs);
    getQuota.mockClear();
    sessionManager.createSession.mockClear();
    const svc3 = createService();
    svc3.start();
    await vi.advanceTimersByTimeAsync(0);
    await svc3.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    currentTimeMs += 10_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-3', 'claude', { type: 'turn_complete' });
    expect(svc3.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS * 4).toISOString(),
    );
    svc3.stop();
  });

  it('does not mutate backoff streaks or set cooldown when a paused quota_paced run finishes', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Paused manual job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    // Establish shortRunStreak = 1 via scheduled run.
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    currentTimeMs += 20_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });

    // Pause clears backoff.
    svc.pauseJob(job.id);
    // Run manually while paused; failure must NOT set cooldown or mutate failStreak.
    await svc.runNow(job.id);
    await svc.waitForIdle();
    emitSessionEvent('sess-2', 'claude', {
      type: 'turn_interrupted',
      reason: 'process_exit',
      at: new Date(currentTimeMs).toISOString(),
    });
    expect(svc.getJob(job.id)!.status).toBe('paused');
    expect(svc.getJob(job.id)!.nextRunAt).toBeUndefined();

    // Resume and verify the next failure starts at base 1m (streak was NOT incremented while paused).
    await svc.resumeJob(job.id);
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    emitSessionEvent('sess-3', 'claude', {
      type: 'turn_interrupted',
      reason: 'process_exit',
      at: new Date(currentTimeMs).toISOString(),
    });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString(),
    );

    svc.stop();
  });

  it('keeps the cooldown set by a synchronous failure during runNow', async () => {
    const svcWithoutSm = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota } as unknown as QuotaService,
      notificationStore: notifications,
      preflight: false,
    });
    svcWithoutSm.start();

    const job = await svcWithoutSm.createJob({
      name: 'No SM job',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    await svcWithoutSm.runNow(job.id);
    await svcWithoutSm.waitForIdle();

    const after = svcWithoutSm.getJob(job.id)!;
    expect(after.status).toBe('waiting_quota');
    expect(after.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_CONCURRENCY_WAIT_MS).toISOString(),
    );
    const persisted = JSON.parse(await fs.readFile(storePath, 'utf8'));
    expect(persisted.quotaPacedBackoff?.[job.id]).toEqual({
      cooldownUntilMs: currentTimeMs + QUOTA_PACED_CONCURRENCY_WAIT_MS,
      failStreak: 1,
    });

    svcWithoutSm.stop();
  });

  it('does not count wrap-up or capped short runs as short-run backoff, and clears backoff when action changes', async () => {
    const svc = createService();
    svc.start();

    const job = await svc.createJob({
      name: 'Wrap-up job',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        minDurationMs: 60_000,
        maxDurationMs: 60_000,
        gracePeriodMs: 10_000,
      },
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'run' },
    });

    // Run 1 hits maxDurationMs (<2m) and wrap-up completes -> normal 60s cooldown, NOT 2m backoff.
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    currentTimeMs += 60_000;
    vi.setSystemTime(currentTimeMs);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessionManager.queueOrSend).toHaveBeenCalledWith(
      'sess-1',
      QUOTA_PACED_WRAP_UP_PROMPT,
      undefined,
      'scheduler',
    );
    emitSessionEvent('sess-1', 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_COMPLETED_COOLDOWN_MS).toISOString(),
    );

    // Run 2 completes in 10s (short run) -> 2m backoff; updating action clears backoff and wakes polling.
    currentTimeMs += QUOTA_PACED_COMPLETED_COOLDOWN_MS;
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    expect(sessionManager.queueOrSend).toHaveBeenCalledTimes(1);
    currentTimeMs += 10_000;
    vi.setSystemTime(currentTimeMs);
    emitSessionEvent('sess-2', 'claude', { type: 'turn_complete' });
    expect(svc.getJob(job.id)!.nextRunAt).toBe(
      new Date(currentTimeMs + QUOTA_PACED_SHORT_RUN_BASE_COOLDOWN_MS).toISOString(),
    );

    getQuota.mockClear();
    sessionManager.createSession.mockClear();
    const updated = await svc.updateJob(job.id, {
      action: { kind: 'new_session', cwd: repoA, agent: 'claude', prompt: 'updated prompt' },
    });
    expect(updated.nextRunAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    await svc.waitForIdle();
    expect(getQuota).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);

    svc.stop();
  });
});
