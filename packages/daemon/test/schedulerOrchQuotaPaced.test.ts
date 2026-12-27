import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QuotaResponse, ScheduleJob, StreamEventPayload } from '@tillr/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { validateProjectCwd } from '../src/projects.js';
import {
  DEFAULT_NO_ISSUE_RETRY_MS,
  ORCH_LOCKED_RETRY_MS,
  orchWorkerRoleToQuotaBucket,
  parseOrchWorkerRole,
  resolveOrchWorkerConfig,
  SchedulerService,
  ScheduleStore,
  ScheduleValidationError,
  validateCreateScheduleRequest,
  validateQuotaPacedAction,
  validateTrigger,
  validateUpdateScheduleRequest,
} from '../src/scheduler/index.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeOrchScript(scriptBody: string): string {
  const binDir = makeTempDir('tillr-qp-orch-bin-');
  const scriptPath = path.join(binDir, 'orch');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return scriptPath;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeQuota(overrides?: {
  claudeFiveHourUsed?: number;
  claudeWeeklyUsed?: number;
  agyGeminiUsed?: number;
  agyClaudeUsed?: number;
}): QuotaResponse {
  const updatedAt = '2026-12-27T12:00:00Z';
  const fiveHourResets = '2026-12-27T15:00:00Z';
  const weeklyResets = '2027-01-01T12:00:00Z';
  return {
    agy: {
      fiveHourRemaining: 100 - (overrides?.agyGeminiUsed ?? 10),
      weeklyRemaining: 90,
      fiveHourResets,
      weeklyResets,
      secondary: {
        label: 'Claude',
        fiveHourRemaining: 100 - (overrides?.agyClaudeUsed ?? 10),
        weeklyRemaining: 90,
        fiveHourResets,
        weeklyResets,
      },
      updatedAt,
    },
    claude: {
      fiveHourRemaining: 100 - (overrides?.claudeFiveHourUsed ?? 10),
      weeklyRemaining: 100 - (overrides?.claudeWeeklyUsed ?? 10),
      fiveHourResets,
      weeklyResets,
      updatedAt,
    },
  };
}

class DummyAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  buildArgs(): string[] {
    return [];
  }
  spawn(): AgentProcess {
    const listeners = new Set<(ev: StreamEventPayload) => void>();
    return {
      sendUserMessage() {
        for (const cb of listeners) {
          cb({ type: 'turn_complete', conversationId: 'c1' });
        }
      },
      cancel() {},
      kill() {},
      onEvent(cb) {
        listeners.add(cb);
      },
      onExit() {},
    };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('quota_paced + orch validation', () => {
  it('accepts quota_paced + orch with explicit buckets and empty buckets', () => {
    const withBuckets = validateCreateScheduleRequest({
      name: 'Orch paced',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', enabled: true, maxConcurrent: 1 }],
      },
      action: { kind: 'orch', cwd: '/repo', maxIssues: 2 },
    });
    expect(withBuckets.ok).toBe(true);

    const emptyBuckets = validateCreateScheduleRequest({
      name: 'Orch auto bucket',
      trigger: { kind: 'quota_paced', buckets: [] },
      action: { kind: 'orch', cwd: '/repo' },
    });
    expect(emptyBuckets.ok).toBe(true);

    const updateEmpty = validateUpdateScheduleRequest(
      { trigger: { kind: 'quota_paced', buckets: [] } },
      { allowEmptyBuckets: true },
    );
    expect(updateEmpty.ok).toBe(true);
  });

  it('rejects empty buckets standalone and rejects non-orch/non-new_session actions', () => {
    expect(validateTrigger({ kind: 'quota_paced', buckets: [] }).ok).toBe(false);
    expect(
      validateCreateScheduleRequest({
        name: 'Session empty',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'new_session', cwd: '/repo', agent: 'claude', prompt: 'hi' },
      }).ok,
    ).toBe(false);
    expect(
      validateQuotaPacedAction(
        { kind: 'quota_paced', buckets: [] },
        { kind: 'new_session', cwd: '/repo', agent: 'claude', prompt: 'hi' },
      ).ok,
    ).toBe(false);
    expect(
      validateQuotaPacedAction(
        { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        { kind: 'shell', cwd: '/repo', command: 'echo hi' },
      ).ok,
    ).toBe(false);
    expect(
      validateQuotaPacedAction(
        { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        { kind: 'follow_up', sessionId: 's1', prompt: 'hi' },
      ).ok,
    ).toBe(false);
  });
});

describe('TOML worker role resolution', () => {
  it('returns default claude/sonnet when [roles.worker] is absent', () => {
    expect(parseOrchWorkerRole('[orchestrator]\nmax_issues = 2\n')).toEqual({
      engine: 'claude',
      model: 'sonnet',
    });
  });

  it('parses [roles.worker] table and [roles] inline table', () => {
    expect(
      parseOrchWorkerRole(`
        [roles.worker]
        engine = "agy" # inline comment
        model = "gemini-3-pro"
      `),
    ).toEqual({ engine: 'agy', model: 'gemini-3-pro' });

    expect(
      parseOrchWorkerRole(`
        [roles]
        worker = { engine = "agy", model = "claude-sonnet-4-6" }
      `),
    ).toEqual({ engine: 'agy', model: 'claude-sonnet-4-6' });

      expect(
        parseOrchWorkerRole(`
          [roles.worker]
          engine = 'claude'
          model = 'opus'
        `),
      ).toEqual({ engine: 'claude', model: 'opus' });

      expect(
        parseOrchWorkerRole(`
          roles.worker.engine = "agy"
          roles.worker.model = "gemini-3-flash"
        `),
      ).toEqual({ engine: 'agy', model: 'gemini-3-flash' });

      expect(
        parseOrchWorkerRole(`
          roles = { worker = { engine = "agy", model = "claude-sonnet-4-6" } }
        `),
      ).toEqual({ engine: 'agy', model: 'claude-sonnet-4-6' });

      expect(
        parseOrchWorkerRole(`
          [roles]
          worker.engine = "agy"
          worker.model = "gemini-3-pro"
        `),
      ).toEqual({ engine: 'agy', model: 'gemini-3-pro' });
  });

  it('ignores fake [roles.worker] headers inside comments and multiline strings', () => {
    const toml = `
      [review]
      # [roles.worker]
      # engine = "agy"
      review_focus = """
      Please inspect carefully.
      [roles.worker]
      engine = "agy"
      model = "gemini-3-pro"
      """
      notes = '''
      [roles.worker]
      engine = "bogus"
      '''
      extra = [
        "[roles.worker]",
        "engine = 'bogus'",
      ]
    `;
    expect(parseOrchWorkerRole(toml)).toEqual({ engine: 'claude', model: 'sonnet' });
  });

  it('throws on unsupported worker engine', () => {
    expect(() =>
      parseOrchWorkerRole(`
        [roles.worker]
        engine = "codex"
        model = "gpt-5"
      `),
    ).toThrow(/Unsupported orch worker engine "codex"/);
  });

  it('maps worker role to quota bucket', () => {
    expect(orchWorkerRoleToQuotaBucket({ engine: 'claude', model: 'sonnet' })).toBe('claude');
    expect(orchWorkerRoleToQuotaBucket({ engine: 'claude', model: 'opus' })).toBe('claude');
    expect(orchWorkerRoleToQuotaBucket({ engine: 'agy', model: 'gemini-3-pro' })).toBe('agy:gemini');
    expect(orchWorkerRoleToQuotaBucket({ engine: 'agy', model: 'Claude-Sonnet-4-6' })).toBe('agy:claude');
  });

  it('resolveOrchWorkerConfig combines remote check, TOML parse, and bucket mapping', async () => {
    const ok = await resolveOrchWorkerConfig('/repo', {
      gitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return {
            exitCode: 0,
            stdout: '[roles.worker]\nengine = "agy"\nmodel = "gemini-3-flash"\n',
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    expect(ok).toEqual({
      ok: true,
      branch: 'main',
      engine: 'agy',
      model: 'gemini-3-flash',
      bucket: 'agy:gemini',
    });

    const bad = await resolveOrchWorkerConfig('/repo', {
      gitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return {
            exitCode: 0,
            stdout: '[roles.worker]\nengine = "invalid"\n',
            stderr: '',
          };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toMatch(/invalid/);
    }
  });
});

describe('quota_paced + orch scheduling integration', () => {
  it('paces strictly on the remote-configured worker bucket, invokes orch without --worker/--reviewer or duration cap', async () => {
    const dir = makeTempDir('tillr-qp-orch-pace-');
    const argsFile = path.join(dir, 'args.json');
    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
      process.exit(0);
    `);

    // Remote config uses agy:gemini; claude quota is full (0% used), agy:gemini is exhausted (100% used).
    let quota = makeQuota({ claudeFiveHourUsed: 0, agyGeminiUsed: 100 });
    const gitRunner = async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
      }
      if (args[0] === 'show') {
        return {
          exitCode: 0,
          stdout: '[roles.worker]\nengine = "agy"\nmodel = "gemini-3-pro"\n',
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };

    const s = new SchedulerService({
      storePath: path.join(dir, 'schedules.json'),
      orchBinary: fakeOrch,
      orchStateRoot: path.join(dir, 'orch-runs'),
      orchPollIntervalMs: 25,
      orchUseSystemdRun: false,
      orchGitRunner: gitRunner,
      orchConfigCacheTtlMs: 0,
      quotaService: { getQuota: async () => quota },
      now: () => Date.parse('2026-12-27T12:00:00Z'),
    });
    s.start();
    try {
      const job = await s.createJob({
        name: 'Orch Gemini',
        trigger: {
          kind: 'quota_paced',
          // Even though claude is listed first with plenty of quota, agy:gemini must govern orch!
          buckets: [{ bucket: 'claude', enabled: true, model: 'opus', effort: 'high' }],
        },
        action: { kind: 'orch', cwd: dir, maxIssues: 2 },
      });

      await s.pollQuotaNow();
      expect(s.getRuns(job.id)).toHaveLength(0);
      expect(s.getJob(job.id)?.status).toBe('waiting_quota');
      expect(s.getJob(job.id)?.quotaStatus?.decision?.candidates.map((c) => c.bucket)).toEqual([
        'agy:gemini',
      ]);

      // Now replenish agy:gemini; orch should start immediately without --worker/--reviewer or duration cap.
      quota = makeQuota({ claudeFiveHourUsed: 100, agyGeminiUsed: 10 });
      await s.pollQuotaNow();
      await waitForCondition(() => s.getRuns(job.id)[0]?.status === 'completed');

      const run = s.getRuns(job.id)[0];
      expect(run.selectedBucket).toBe('agy:gemini');
      expect(run.computedMaxDurationMs).toBeUndefined();
      expect(run.decision?.computedMaxDurationMs).toBeUndefined();
      expect(run.orchOutcome).toBe('no_ready_issues');
      expect(JSON.parse(fs.readFileSync(argsFile, 'utf8'))).toEqual(['run', '--max', '2']);

      // no_ready_issues must return to waiting_quota with DEFAULT_NO_ISSUE_RETRY_MS and no failStreak.
      const updated = s.getJob(job.id)!;
      expect(updated.status).toBe('waiting_quota');
      expect(updated.lastError).toBeUndefined();
      const expectedNext = Date.parse('2026-12-27T12:00:00Z') + DEFAULT_NO_ISSUE_RETRY_MS;
      expect(Date.parse(updated.nextRunAt!)).toBe(expectedNext);
      const stored = new ScheduleStore(path.join(dir, 'schedules.json')).load();
      expect(stored.quotaPacedBackoff?.[job.id]?.failStreak).toBeUndefined();
    } finally {
      s.stop();
    }
  });

  it('tracks agyBusy, busyBuckets, and globalActiveRuns across daemon restart', async () => {
    const dir = makeTempDir('tillr-qp-orch-restart-');
    const otherDir = makeTempDir('tillr-qp-other-');
    const releaseFile = path.join(dir, 'release');
    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      const tick = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(tick, 20);
          return;
        }
        process.exit(0);
      };
      tick();
    `);
    const gitRunner = async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
      }
      if (args[0] === 'show') {
        return {
          exitCode: 0,
          stdout: '[roles.worker]\nengine = "agy"\nmodel = "gemini-3-pro"\n',
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };
    const storePath = path.join(dir, 'schedules.json');
    const stateRoot = path.join(dir, 'orch-runs');
    const quota = makeQuota({ agyGeminiUsed: 10, agyClaudeUsed: 10, claudeFiveHourUsed: 10 });
    const createSession = vi.fn(async () => ({ sessionId: 's-other' }));

    const s1 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
      orchGitRunner: gitRunner,
      quotaService: { getQuota: async () => quota },
      sessionManager: {
        createSession,
        sendMessage: vi.fn(),
        queueOrSend: vi.fn(),
      },
    });
    s1.start();

    const orchJob = await s1.createJob({
      name: 'Orch AGY',
      trigger: { kind: 'quota_paced', buckets: [] },
      action: { kind: 'orch', cwd: dir, maxIssues: 1 },
    });
    await s1.pollQuotaNow();
    await waitForCondition(() => {
      const rec = new ScheduleStore(storePath).load().activeOrchRuns;
      return Boolean(rec && Object.values(rec)[0]?.selectedBucket === 'agy:gemini');
    });

    // Restart daemon while orch run is still alive.
    s1.stop();

    const s2 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
      orchGitRunner: gitRunner,
      quotaService: { getQuota: async () => quota },
      sessionManager: {
        createSession,
        sendMessage: vi.fn(),
        queueOrSend: vi.fn(),
      },
    });
    s2.start();
    try {
      const agyClaudeJob = await s2.createJob({
        name: 'Other AGY Session',
        trigger: {
          kind: 'quota_paced',
          buckets: [{ bucket: 'agy:claude', model: 'claude-sonnet-4', enabled: true, maxConcurrent: 1 }],
          maxConcurrentGlobal: 1,
        },
        action: { kind: 'new_session', cwd: otherDir, agent: 'agy', prompt: 'work' },
      });

      await s2.pollQuotaNow();
      // Blocked by agyBusy + globalActiveRuns from rehydrated orch run.
      expect(createSession).not.toHaveBeenCalled();
      expect(s2.getRuns(agyClaudeJob.id)).toHaveLength(0);

      fs.writeFileSync(releaseFile, 'go\n', 'utf8');
      await waitForCondition(() => s2.getRuns(orchJob.id)[0]?.status === 'completed');

      await s2.pollQuotaNow();
      await waitForCondition(() => createSession.mock.calls.length === 1);
    } finally {
      fs.writeFileSync(releaseFile, 'go\n', 'utf8');
      s2.stop();
    }
  });

  it('handles deferred_locked without fail streak and increments fail streak on error', async () => {
    const dir = makeTempDir('tillr-qp-orch-outcomes-');
    let mode: 'locked' | 'error' = 'locked';
    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      const m = fs.readFileSync(${JSON.stringify(path.join(dir, 'mode'))}, 'utf8').trim();
      if (m === 'locked') {
        process.stderr.write('Another orch run is active\\n');
        process.exit(2);
      }
      process.stderr.write('boom failure\\n');
      process.exit(1);
    `);
    fs.writeFileSync(path.join(dir, 'mode'), mode, 'utf8');

    const baseTime = Date.parse('2026-12-27T12:00:00Z');
    let nowMs = baseTime;
    const storePath = path.join(dir, 'schedules.json');
    const s = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: path.join(dir, 'orch-runs'),
      orchPollIntervalMs: 25,
      orchUseSystemdRun: false,
      orchConfigCacheTtlMs: 0,
      orchGitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return { exitCode: 0, stdout: '[orchestrator]\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
      quotaService: { getQuota: async () => makeQuota() },
      now: () => nowMs,
    });
    s.start();
    try {
      const job = await s.createJob({
        name: 'Orch Outcomes',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });

      await s.pollQuotaNow();
      await waitForCondition(() => s.getRuns(job.id)[0]?.orchOutcome === 'deferred_locked');
      expect(s.getJob(job.id)?.status).toBe('waiting_quota');
      expect(s.getJob(job.id)?.lastError).toBeUndefined();
      expect(Date.parse(s.getJob(job.id)!.nextRunAt!)).toBe(baseTime + ORCH_LOCKED_RETRY_MS);
      expect(new ScheduleStore(storePath).load().quotaPacedBackoff?.[job.id]?.failStreak).toBeUndefined();

      // Advance past locked cooldown and trigger an error.
      mode = 'error';
      fs.writeFileSync(path.join(dir, 'mode'), mode, 'utf8');
      nowMs = baseTime + ORCH_LOCKED_RETRY_MS + 1_000;
      await s.pollQuotaNow();
      await waitForCondition(() => s.getRuns(job.id)[0]?.status === 'failed');
      expect(s.getJob(job.id)?.status).toBe('waiting_quota');
      expect(s.getJob(job.id)?.lastError).toMatch(/boom failure/);
      expect(new ScheduleStore(storePath).load().quotaPacedBackoff?.[job.id]?.failStreak).toBe(1);
      expect(Date.parse(s.getJob(job.id)!.nextRunAt!)).toBe(nowMs + 60_000);
    } finally {
      s.stop();
    }
  });

  it('sets quotaStatus.reason and lastError cleanly on missing binary or missing remote config', async () => {
    const dir = makeTempDir('tillr-qp-orch-err-');
    const sMissingBin = new SchedulerService({
      storePath: path.join(dir, 'schedules-bin.json'),
      orchBinary: path.join(dir, 'does-not-exist-orch'),
      quotaService: { getQuota: async () => makeQuota() },
    });
    sMissingBin.start();
    try {
      const job = await sMissingBin.createJob({
        name: 'Missing Bin',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });
      await sMissingBin.pollQuotaNow();
      expect(sMissingBin.getJob(job.id)?.lastError).toMatch(/orch binary not found/i);
      expect(sMissingBin.getJob(job.id)?.quotaStatus?.reason).toMatch(/orch binary not found/i);
    } finally {
      sMissingBin.stop();
    }

    const fakeOrch = writeFakeOrchScript('process.exit(0);');
    const sMissingCfg = new SchedulerService({
      storePath: path.join(dir, 'schedules-cfg.json'),
      orchBinary: fakeOrch,
      orchGitRunner: async () => ({ exitCode: 1, stdout: '', stderr: 'not a git repo' }),
      quotaService: { getQuota: async () => makeQuota() },
    });
    sMissingCfg.start();
    try {
      const job = await sMissingCfg.createJob({
        name: 'Missing Config',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });
      await sMissingCfg.pollQuotaNow();
      expect(sMissingCfg.getJob(job.id)?.lastError).toMatch(/origin default branch/i);
      expect(sMissingCfg.getJob(job.id)?.quotaStatus?.reason).toMatch(/origin default branch/i);
    } finally {
      sMissingCfg.stop();
    }
  });
});

describe('same-repository overlap guard (orch <-> issueWorker)', () => {
  it('blocks conflicting active schedules by cwd or GitHub repo and allows when paused', async () => {
    const dirA = makeTempDir('tillr-overlap-a-');
    const dirB = makeTempDir('tillr-overlap-b-');
    const repos: Record<string, { owner: string; repo: string } | null> = {
      [dirA]: { owner: 'Acme', repo: 'App' },
      [dirB]: { owner: 'acme', repo: 'app' },
    };

    const s = new SchedulerService({
      storePath: path.join(dirA, 'schedules.json'),
      resolveRepo: async (cwd) => repos[path.resolve(cwd)] ?? null,
    });
    s.start();
    try {
      const iwJob = await s.createJob({
        name: 'IW Primary',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: dirA,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });

      // Same cwd rejected.
      await expect(
        s.createJob({
          name: 'Orch Same Cwd',
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: dirA },
        }),
      ).rejects.toThrow(ScheduleValidationError);

      // Different local dir, same GitHub owner/repo rejected.
      await expect(
        s.createJob({
          name: 'Orch Same Repo',
          trigger: { kind: 'interval', everyMs: 60_000 },
          action: { kind: 'orch', cwd: dirB },
        }),
      ).rejects.toThrow(/issue-worker schedule "IW Primary"/i);

      // Pausing allows creating the orch schedule.
      s.pauseJob(iwJob.id);
      const orchJob = await s.createJob({
        name: 'Orch After Pause',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dirB },
      });

      // Resuming or runNow on paused issueWorker now fails while orch is active.
      await expect(s.resumeJob(iwJob.id)).rejects.toThrow(ScheduleValidationError);
      await expect(s.runNow(iwJob.id)).rejects.toThrow(/orch schedule "Orch After Pause"/i);

      // Renaming or changing missedPolicy on an active conflicting job is never blocked.
      const renamed = await s.updateJob(orchJob.id, { name: 'Orch Renamed', missedPolicy: 'run_now' });
      expect(renamed.name).toBe('Orch Renamed');

      // Updating active orch schedule to point to a different repo is allowed; updating back conflicts.
      const dirC = makeTempDir('tillr-overlap-c-');
      repos[dirC] = { owner: 'other', repo: 'proj' };
      const iwC = await s.createJob({
        name: 'IW Other',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: dirC,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true, repo: 'other/proj' },
        },
      });
      await expect(
        s.updateJob(orchJob.id, { action: { kind: 'orch', cwd: dirC } }),
      ).rejects.toThrow(/issue-worker schedule "IW Other"/i);
      expect(iwC.status).toBe('waiting_quota');
    } finally {
      s.stop();
    }
  });

  it('blocks reactivating completed/failed jobs via updateJob({ trigger }), serializes concurrent creates, and guards live deleted orch runs', async () => {
    const dir = makeTempDir('tillr-overlap-edge-');
    const storePath = path.join(dir, 'schedules.json');
    const releaseFile = path.join(dir, 'release');
    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      const tick = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(tick, 20);
          return;
        }
        process.exit(0);
      };
      tick();
    `);
    const gitRunner = async (args: string[]) => {
      if (args[0] === 'symbolic-ref') {
        return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
      }
      if (args[0] === 'show') {
        return { exitCode: 0, stdout: '[roles.worker]\nengine = "claude"\nmodel = "sonnet"\n', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    };

    // 1. Concurrent createJob calls for opposite kinds on same repo: exactly one succeeds.
    const sRace = new SchedulerService({
      storePath: path.join(dir, 'race.json'),
      resolveRepo: async () => ({ owner: 'acme', repo: 'race' }),
    });
    sRace.start();
    try {
      const results = await Promise.allSettled([
        sRace.createJob({
          name: 'Orch Race',
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: dir },
        }),
        sRace.createJob({
          name: 'IW Race',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: dir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true },
          },
        }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ScheduleValidationError);
    } finally {
      sRace.stop();
    }

    // 2. Reactivating completed or failed orch job via updateJob({ trigger }) is blocked when IW is active.
    const storeReactivate = path.join(dir, 'reactivate.json');
    const nowIso = new Date().toISOString();
    new ScheduleStore(storeReactivate).save({
      version: 1,
      jobs: [
        {
          id: 'done-orch',
          name: 'Done Orch',
          trigger: { kind: 'at', runAt: '2026-12-01T00:00:00.000Z' },
          action: { kind: 'orch', cwd: dir },
          missedPolicy: 'skip',
          status: 'completed',
          createdAt: nowIso,
          updatedAt: nowIso,
          runCount: 1,
        },
        {
          id: 'failed-orch',
          name: 'Failed Orch',
          trigger: { kind: 'at', runAt: '2026-12-01T00:00:00.000Z' },
          action: { kind: 'orch', cwd: dir },
          missedPolicy: 'skip',
          status: 'failed',
          createdAt: nowIso,
          updatedAt: nowIso,
          runCount: 1,
        },
      ],
      runs: {},
      quotaWaitMeta: {},
    });
    const sReact = new SchedulerService({
      storePath: storeReactivate,
      resolveRepo: async () => ({ owner: 'acme', repo: 'react' }),
    });
    sReact.start();
    try {
      await sReact.createJob({
        name: 'IW Active',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: dir,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });
      await expect(
        sReact.updateJob('done-orch', { trigger: { kind: 'interval', everyMs: 60_000 } }),
      ).rejects.toThrow(ScheduleValidationError);
      await expect(
        sReact.updateJob('failed-orch', { trigger: { kind: 'quota_paced', buckets: [] } }),
      ).rejects.toThrow(ScheduleValidationError);
    } finally {
      sReact.stop();
    }

    // 3. Pausing or deleting a running orch job still blocks issueWorker until orch finishes.
    const sLive = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: path.join(dir, 'orch-runs'),
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
      orchGitRunner: gitRunner,
      resolveRepo: async () => ({ owner: 'acme', repo: 'live' }),
    });
    sLive.start();
    try {
      const orchJob = await sLive.createJob({
        name: 'Orch Live',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });
      const run = await sLive.runNow(orchJob.id);
      expect(run.selectedBucket).toBe('claude');
      await waitForCondition(() => Object.keys(new ScheduleStore(storePath).load().activeOrchRuns ?? {}).length === 1);

      sLive.pauseJob(orchJob.id);
      await expect(
        sLive.createJob({
          name: 'IW Blocked While Paused Orch Runs',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: dir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true },
          },
        }),
      ).rejects.toThrow(ScheduleValidationError);

      sLive.deleteJob(orchJob.id);
      await expect(
        sLive.createJob({
          name: 'IW Blocked While Deleted Orch Runs',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: dir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true },
          },
        }),
      ).rejects.toThrow(ScheduleValidationError);

      fs.writeFileSync(releaseFile, 'go\n', 'utf8');
      await waitForCondition(() => Object.keys(new ScheduleStore(storePath).load().activeOrchRuns ?? {}).length === 0);

      const allowedIw = await sLive.createJob({
        name: 'IW Allowed After Orch Exit',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: dir,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });
      expect(allowedIw.status).toBe('waiting_quota');
    } finally {
      fs.writeFileSync(releaseFile, 'go\n', 'utf8');
      sLive.stop();
    }
  });

  it('runNow on quota_paced orch throws ScheduleValidationError on invalid worker config and never launches orch', async () => {
    const dir = makeTempDir('tillr-qp-orch-runnow-');
    const markerFile = path.join(dir, 'ran');
    const fakeOrch = writeFakeOrchScript(`require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, '1');`);
    const s = new SchedulerService({
      storePath: path.join(dir, 'schedules.json'),
      orchBinary: fakeOrch,
      orchStateRoot: path.join(dir, 'orch-runs'),
      orchUseSystemdRun: false,
      orchGitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return { exitCode: 0, stdout: '[roles.worker]\nengine = "invalid"\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    s.start();
    try {
      const job = await s.createJob({
        name: 'Orch Bad Config',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });
      await expect(s.runNow(job.id)).rejects.toThrow(ScheduleValidationError);
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(s.getRuns(job.id)).toHaveLength(0);
    } finally {
      s.stop();
    }
  });

  it('clears stale lastError when orch binary/config recover even if quota is depleted, and blocks pre-existing conflicts at poll', async () => {
    const dir = makeTempDir('tillr-qp-orch-recover-');
    let configOk = false;
    const fakeOrch = writeFakeOrchScript('process.exit(0);');
    const storePath = path.join(dir, 'schedules.json');
    const s = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchConfigCacheTtlMs: 0,
      orchGitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return configOk
            ? { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: 'no origin' };
        }
        if (args[0] === 'show') {
          return { exitCode: 0, stdout: '[roles.worker]\nengine = "claude"\nmodel = "sonnet"\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
      quotaService: { getQuota: async () => makeQuota({ claudeFiveHourUsed: 100 }) },
      resolveRepo: async () => ({ owner: 'acme', repo: 'recover' }),
    });
    s.start();
    try {
      const job = await s.createJob({
        name: 'Orch Recover',
        trigger: { kind: 'quota_paced', buckets: [] },
        action: { kind: 'orch', cwd: dir },
      });
      await s.pollQuotaNow();
      expect(s.getJob(job.id)?.lastError).toMatch(/origin default branch/i);

      configOk = true;
      await s.pollQuotaNow();
      expect(s.getJob(job.id)?.lastError).toBeUndefined();
      expect(s.getRuns(job.id)).toHaveLength(0);
    } finally {
      s.stop();
    }

    // Pre-existing conflict loaded straight from disk must be deferred at poll time.
    const conflictStore = path.join(dir, 'preexisting.json');
    const nowIso = new Date().toISOString();
    new ScheduleStore(conflictStore).save({
      version: 1,
      jobs: [
        {
          id: 'pre-orch',
          name: 'Pre Orch',
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: dir },
          missedPolicy: 'skip',
          status: 'waiting_quota',
          createdAt: nowIso,
          updatedAt: nowIso,
          runCount: 0,
        },
        {
          id: 'pre-iw',
          name: 'Pre IW',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: dir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true },
          },
          missedPolicy: 'skip',
          status: 'waiting_quota',
          createdAt: nowIso,
          updatedAt: nowIso,
          runCount: 0,
        },
      ],
      runs: {},
      quotaWaitMeta: {},
    });
    const sPre = new SchedulerService({
      storePath: conflictStore,
      orchBinary: fakeOrch,
      orchGitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return { exitCode: 0, stdout: '[roles.worker]\nengine = "claude"\nmodel = "sonnet"\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
      quotaService: { getQuota: async () => makeQuota() },
      resolveRepo: async () => ({ owner: 'acme', repo: 'pre' }),
      now: () => Date.parse('2026-12-27T12:00:00Z'),
    });
    sPre.start();
    try {
      await sPre.pollQuotaNow();
      expect(sPre.getRuns('pre-orch')).toHaveLength(0);
      expect(sPre.getRuns('pre-iw')).toHaveLength(0);
      expect(sPre.getJob('pre-orch')?.lastError).toMatch(/issue-worker schedule "Pre IW"/i);
      expect(sPre.getJob('pre-iw')?.lastError).toMatch(/orch schedule "Pre Orch"/i);
    } finally {
      sPre.stop();
    }
  });

  it('returns HTTP 400 with clear error message on overlap across create/patch/resume/run routes', async () => {
    const tmpDir = makeTempDir('tillr-overlap-srv-');
    const projDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(projDir);
    const worktreesRoot = path.join(tmpDir, 'worktrees');
    const adapter = new DummyAdapter();
    const sessionManager = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { worktreesRoot },
    );
    const scheduler = new SchedulerService({
      storePath: path.join(tmpDir, 'schedules.json'),
      sessionManager,
      validateCwd: (cwd) => validateProjectCwd(cwd, tmpDir, undefined, worktreesRoot),
      resolveRepo: async () => ({ owner: 'acme', repo: 'demo' }),
    });
    scheduler.start();

    const token = 'overlap-secret';
    const headers = { authorization: `Bearer ${token}` };
    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager,
      worktreesRoot,
      schedulerService: scheduler,
    });

    try {
      const iwRes = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers,
        payload: {
          name: 'IW Demo',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: projDir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true },
          },
        },
      });
      expect(iwRes.statusCode).toBe(201);
      const iwJob = iwRes.json() as ScheduleJob;

      // POST create conflict -> 400.
      const conflictCreate = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers,
        payload: {
          name: 'Orch Demo',
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: projDir },
        },
      });
      expect(conflictCreate.statusCode).toBe(400);
      expect(conflictCreate.json().error).toMatch(/issue-worker schedule "IW Demo"/i);

      // Pause IW, create orch, then resume/run IW -> 400.
      expect(
        (await app.inject({ method: 'POST', url: `/api/schedules/${iwJob.id}/pause`, headers }))
          .statusCode,
      ).toBe(200);

      const orchRes = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers,
        payload: {
          name: 'Orch Demo',
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: projDir },
        },
      });
      expect(orchRes.statusCode).toBe(201);
      const orchJob = orchRes.json() as ScheduleJob;

      const resumeConflict = await app.inject({
        method: 'POST',
        url: `/api/schedules/${iwJob.id}/resume`,
        headers,
      });
      expect(resumeConflict.statusCode).toBe(400);
      expect(resumeConflict.json().error).toMatch(/orch schedule "Orch Demo"/i);

      const runConflict = await app.inject({
        method: 'POST',
        url: `/api/schedules/${iwJob.id}/run`,
        headers,
      });
      expect(runConflict.statusCode).toBe(400);
      expect(runConflict.json().error).toMatch(/orch schedule "Orch Demo"/i);

      // PATCH conflict on active orch moving to a conflicting repo -> 400.
      const otherDir = path.join(tmpDir, 'other');
      fs.mkdirSync(otherDir);
      const iwOther = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers,
        payload: {
          name: 'IW Other',
          trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
          action: {
            kind: 'new_session',
            cwd: otherDir,
            agent: 'claude',
            prompt: '',
            issueWorker: { enabled: true, repo: 'other/repo' },
          },
        },
      });
      expect(iwOther.statusCode).toBe(201);
      const patchConflict = await app.inject({
        method: 'PATCH',
        url: `/api/schedules/${orchJob.id}`,
        headers,
        payload: { action: { kind: 'orch', cwd: otherDir } },
      });
      expect(patchConflict.statusCode).toBe(400);
      expect(patchConflict.json().error).toMatch(/issue-worker schedule/i);
    } finally {
      scheduler.stop();
      await app.close();
    }
  });
});
