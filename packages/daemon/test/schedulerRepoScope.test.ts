import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateSessionResponse, QuotaResponse, StreamEventPayload } from '@tillr/shared';
import type { SessionEventHook } from '../src/sessions/sessionManager.js';
import {
  createIssueWorkerPreflight,
  SchedulerService,
  ScheduleValidationError,
  selectNextIssue,
  type GhOpenIssue,
  type GhRunner,
} from '../src/scheduler/index.js';

function issue(number: number, overrides: Partial<GhOpenIssue> = {}): GhOpenIssue {
  return {
    number,
    title: `Issue ${number}`,
    body: '',
    url: `https://github.com/acme/app/issues/${number}`,
    labels: [],
    assignees: [],
    milestone: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, number)).toISOString(),
    ...overrides,
  };
}

const quota: QuotaResponse = {
  agy: { fiveHourRemaining: 80, weeklyRemaining: 90, updatedAt: '2026-12-14T10:00:00Z' },
  claude: { fiveHourRemaining: 80, weeklyRemaining: 90, updatedAt: '2026-12-14T10:00:00Z' },
};

let tmp: string;
let repoDir: string;
let storePath: string;
let issues: GhOpenIssue[];
let openPrs: unknown[];
let sessions: number;
let hooks: SessionEventHook[];
let services: SchedulerService[];
const nowMs = Date.parse('2026-12-14T10:00:00Z');

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-reposcope-'));
  repoDir = path.join(tmp, 'checkout');
  storePath = path.join(tmp, 'schedules.json');
  await fs.mkdir(repoDir);
  issues = [issue(5), issue(6)];
  openPrs = [];
  sessions = 0;
  hooks = [];
  services = [];
});

afterEach(async () => {
  for (const svc of services) svc.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

function remotes(map: Record<string, string>): void {
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  for (const [name, repo] of Object.entries(map)) {
    execFileSync('git', ['remote', 'add', name, `https://github.com/${repo}.git`], { cwd: repoDir });
  }
}

const runGh = vi.fn<GhRunner>(async (args) => JSON.stringify(args[0] === 'issue' ? issues : openPrs));

function create({ dirty = false } = {}): SchedulerService {
  const svc = new SchedulerService({
    storePath,
    now: () => nowMs,
    quotaService: { getQuota: vi.fn(async () => quota) },
    sessionManager: {
      createSession: vi.fn(async () => {
        sessions += 1;
        const worktreePath = path.join(tmp, `wt-${sessions}`);
        await fs.mkdir(worktreePath);
        return { sessionId: `sess-${sessions}`, worktreePath } as CreateSessionResponse;
      }),
      sendMessage: vi.fn(async () => {}),
      addEventHook: (hook: SessionEventHook) => {
        hooks.push(hook);
        return () => {};
      },
      getSessionCwd: () => null,
    } as never,
    preflight: createIssueWorkerPreflight({ runGh }),
    hasUnpublishedWork: async () => dirty,
  });
  svc.start();
  services.push(svc);
  return svc;
}

const action = (repo?: string, prompt = '') => ({
  kind: 'new_session' as const,
  cwd: repoDir,
  agent: 'claude' as const,
  prompt,
  issueWorker: { enabled: true, ...(repo ? { repo } : {}) },
});

// Paused right away so that only the test decides when a run starts.
async function createJob(svc: SchedulerService, name: string, repo?: string) {
  const job = await svc.createJob({
    name,
    trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
    action: action(repo),
  });
  return svc.pauseJob(job.id);
}

async function runToEnd(svc: SchedulerService, jobId: string) {
  const run = await svc.runNow(jobId);
  await svc.waitForIdle();
  const done: StreamEventPayload = { type: 'turn_complete' };
  for (const hook of [...hooks]) {
    hook({ sessionId: `sess-${sessions}`, agent: 'claude', cwd: repoDir }, done);
  }
  await svc.waitForIdle();
  return run;
}

describe('held issues are scoped by repository', () => {
  beforeEach(() => remotes({ origin: 'acme/app', upstream: 'acme/lib' }));

  it('does not let an issue of one repo block or release the same number of another', async () => {
    const svc = create();
    const app = await createJob(svc, 'App', 'acme/app');
    const lib = await createJob(svc, 'Lib', 'acme/lib');
    expect((await runToEnd(svc, app.id)).issueNumber).toBe(5);
    expect(svc.getRuns(app.id)[0].issueRepo).toBe('acme/app');

    expect(await svc.getHeldIssues(lib.id)).toEqual({ heldIssues: [] });
    expect((await svc.releaseHeldIssue(lib.id, 5)).released).toBe(false);
    expect(svc.getRuns(app.id)[0].releasedAt).toBeUndefined();

    expect((await runToEnd(svc, lib.id)).issueNumber).toBe(5);
    expect((await svc.releaseHeldIssue(lib.id, 5)).released).toBe(true);
    expect(svc.getRuns(app.id)[0].releasedAt).toBeUndefined();
    expect((await svc.getHeldIssues(app.id))?.heldIssues.map((h) => h.jobId)).toEqual([app.id]);
  });

  it('keeps the repo recorded on a run when the job is edited later', async () => {
    const svc = create();
    const app = await createJob(svc, 'App', 'acme/app');
    await runToEnd(svc, app.id);
    await svc.updateJob(app.id, { action: action('acme/lib') });
    expect(await svc.getHeldIssues(app.id)).toEqual({ heldIssues: [] });
  });

  it('attributes old runs without a recorded repo to the owning job', async () => {
    const first = create();
    const app = await createJob(first, 'App', 'acme/app');
    const lib = await createJob(first, 'Lib', 'acme/lib');
    await runToEnd(first, app.id);
    first.stop();
    const saved = JSON.parse(await fs.readFile(storePath, 'utf8'));
    delete saved.runs[app.id][0].issueRepo;
    await fs.writeFile(storePath, JSON.stringify(saved));

    const svc = create();
    expect(await svc.getHeldIssues(lib.id)).toEqual({ heldIssues: [] });
    expect((await svc.getHeldIssues(app.id))?.heldIssues.map((h) => h.issueNumber)).toEqual([5]);
  });

  it.each([
    ['recorded', false],
    ['legacy', true],
  ])('does not release %s runs of two repos from a job whose repo is unknown', async (_name, legacy) => {
    const first = create();
    const app = await createJob(first, 'App', 'acme/app');
    const lib = await createJob(first, 'Lib', 'acme/lib');
    const any = await createJob(first, 'Any');
    await runToEnd(first, app.id);
    await runToEnd(first, lib.id);
    first.stop();
    if (legacy) {
      const saved = JSON.parse(await fs.readFile(storePath, 'utf8'));
      for (const id of [app.id, lib.id]) delete saved.runs[id][0].issueRepo;
      await fs.writeFile(storePath, JSON.stringify(saved));
    }

    // Unpublished work in runs that stay held must not ask for a pointless confirmation.
    const svc = create({ dirty: true });
    for (const opts of [undefined, { confirmUnpublished: true }]) {
      const res = await svc.releaseHeldIssue(any.id, 5, opts);
      expect(res.released).toBe(false);
      expect(res.heldIssues.map((h) => h.issueNumber)).toEqual([5]);
    }
    for (const id of [app.id, lib.id]) expect(svc.getRuns(id)[0].releasedAt).toBeUndefined();
  });

  it('keeps blocking by folder when the repo of a job cannot be told apart', async () => {
    const svc = create();
    const app = await createJob(svc, 'App', 'acme/app');
    // No configured repo and two GitHub remotes: gh may list either of them.
    const any = await createJob(svc, 'Any');
    await runToEnd(svc, app.id);
    expect((await runToEnd(svc, any.id)).issueNumber).toBe(6);
  });
});

describe('folder and issue repository mismatch', () => {
  it('rejects create and update, checking every GitHub remote', async () => {
    remotes({ origin: 'me/fork', upstream: 'acme/app' });
    const svc = create();
    const wrong = createJob(svc, 'Wrong', 'acme/other');
    await expect(wrong).rejects.toThrow(ScheduleValidationError);
    await expect(wrong).rejects.toThrow(
      new RegExp(`${repoDir}.*me/fork, acme/app.*acme/other`),
    );
    const ok = await createJob(svc, 'Upstream', 'Acme/App');
    await expect(svc.updateJob(ok.id, { action: action('acme/other') })).rejects.toThrow(
      'acme/other',
    );
  });

  it('allows a folder without GitHub remotes', async () => {
    const svc = create();
    await expect(createJob(svc, 'No git', 'acme/app')).resolves.toBeDefined();
  });

  it('keeps an already mismatched job editable but does not start it', async () => {
    const svc = create();
    const job = await createJob(svc, 'Old', 'acme/app');
    remotes({ origin: 'acme/other' });
    await expect(svc.updateJob(job.id, { name: 'Renamed' })).resolves.toMatchObject({
      name: 'Renamed',
    });

    runGh.mockClear();
    await svc.resumeJob(job.id);
    await expect(svc.runNow(job.id)).rejects.toMatchObject({ code: 'repo_folder_mismatch' });
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(runGh).not.toHaveBeenCalled();
    expect(svc.getRuns(job.id)).toEqual([]);
    const current = svc.getJob(job.id)!;
    expect(current.quotaStatus?.reason).toContain('acme/other');
    expect(Date.parse(current.nextRunAt!)).toBeGreaterThan(nowMs);
  });
});

describe('skipped issues', () => {
  it('lists each skipped item with its reason and open PR', () => {
    const result = selectNextIssue(
      [issue(1), issue(2), issue(3)],
      [{ number: 40, closingIssuesReferences: [{ number: 2 }] }],
      { excludeNumbers: [1] },
    );
    expect(result.skippedIssues).toEqual([
      { number: 1, title: 'Issue 1', reason: 'excluded' },
      { number: 2, title: 'Issue 2', reason: 'open_pr', prNumber: 40 },
    ]);
  });

  it('is capped on the quota status and cleared once work is found', async () => {
    issues = Array.from({ length: 25 }, (_, i) => issue(i + 1, { title: 'x'.repeat(500) }));
    openPrs = issues.map((i) => ({ number: 100 + i.number, closingIssuesReferences: [i] }));
    const svc = create();
    const job = await createJob(svc, 'App');
    await expect(svc.runNow(job.id)).rejects.toMatchObject({ code: 'no_eligible_issues' });
    const skipped = svc.getJob(job.id)!.quotaStatus!.skippedIssues!;
    expect(skipped).toHaveLength(20);
    expect(skipped[0]).toMatchObject({ number: 1, reason: 'open_pr', prNumber: 101 });
    expect(skipped[0].title.length).toBeLessThanOrEqual(120);

    openPrs = [];
    await svc.runNow(job.id);
    await svc.waitForIdle();
    expect(svc.getJob(job.id)!.quotaStatus?.skippedIssues).toBeUndefined();
  });

  it('includes items the user rejected', async () => {
    const preflight = createIssueWorkerPreflight({
      runGh,
      identity: { login: async () => 'me' },
      decisions: {
        get: () => ({ decision: 'rejected' }),
      } as never,
    });
    issues = [issue(7, { author: { login: 'stranger' } })];
    const result = await preflight({
      job: { action: { ...action(), requireApprovalForExternalGithub: true } },
    } as never);
    expect(result).toMatchObject({
      ok: false,
      skippedIssues: [{ number: 7, title: 'Issue 7', reason: 'rejected' }],
    });
  });
});
