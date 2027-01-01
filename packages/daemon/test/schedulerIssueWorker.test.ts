import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentType,
  CreateSessionResponse,
  QuotaResponse,
  ScheduleJob,
  StreamEventPayload,
} from '@tillr/shared';
import type { SessionEventHook } from '../src/sessions/sessionManager.js';
import {
  buildIssueWorkerPrompt,
  createIssueWorkerPreflight,
  DEFAULT_NO_ISSUE_RETRY_MS,
  extractLinkedIssueNumbersFromPrs,
  hasUnpublishedWork,
  MAX_ISSUE_BODY_CHARS,
  MAX_NO_ISSUE_RETRY_MS,
  MIN_NO_ISSUE_RETRY_MS,
  ScheduleBusyError,
  SchedulerService,
  ScheduleValidationError,
  selectNextIssue,
  formatSkipReasons,
  validateAction,
  validateIssueWorkerConfig,
  validateQuotaPacedAction,
  type GhOpenIssue,
  type GhOpenPr,
  type GhRunner,
} from '../src/scheduler/index.js';

function makeIssue(overrides: Partial<GhOpenIssue> & { number: number }): GhOpenIssue {
  return {
    title: `Issue ${overrides.number}`,
    body: `Body for issue ${overrides.number}`,
    url: `https://github.com/acme/repo/issues/${overrides.number}`,
    labels: [],
    assignees: [],
    milestone: null,
    createdAt: `2026-12-01T0${overrides.number % 10}:00:00Z`,
    ...overrides,
  };
}

function makeQuota(overrides?: Partial<{
  agyGeminiFive: number | null;
  agyGeminiWeek: number | null;
  claudeFive: number | null;
  claudeWeek: number | null;
}>): QuotaResponse {
  const updatedAt = '2026-12-14T10:00:00Z';
  return {
    agy: {
      fiveHourRemaining: overrides?.agyGeminiFive ?? 80,
      weeklyRemaining: overrides?.agyGeminiWeek ?? 90,
      secondary: {
        label: 'Claude',
        fiveHourRemaining: 0,
        weeklyRemaining: 0,
      },
      updatedAt,
    },
    claude: {
      fiveHourRemaining: overrides?.claudeFive ?? 80,
      weeklyRemaining: overrides?.claudeWeek ?? 90,
      updatedAt,
    },
  };
}

describe('extractLinkedIssueNumbersFromPrs', () => {
  it('collects closingIssuesReferences, PR title refs, body keywords, and branch issue numbers while ignoring semver and bare headings', () => {
    const prs: GhOpenPr[] = [
      {
        number: 500,
        title: 'fix: handle edge case (#12)',
        body: [
          '# 999',
          'Some unrelated note with number 888 and #777.',
          'Closes #13',
          'Fixes: #14',
          'Resolves #15',
          'Part of #16',
          'Refs #17',
          'References #18',
          'For #19',
        ].join('\n'),
        headRefName: 'feat/363-foo',
        closingIssuesReferences: [{ number: 11 }],
      },
      {
        number: 501,
        title: 'chore: release v1.2.3',
        body: 'Bump version to 1.2.3',
        headRefName: 'release/v1.2.3',
      },
      {
        number: 502,
        headRefName: 'fix/71-bar',
      },
      {
        number: 503,
        headRefName: 'issue-42',
      },
      {
        number: 504,
        headRefName: '205-quick-fix',
      },
      {
        number: 505,
        headRefName: 'chore/2026-12-27-fix',
      },
      {
        number: 506,
        headRefName: 'node-22',
      },
      {
        number: 507,
        headRefName: 'feat/node-22-upgrade',
      },
    ];

    const linked = extractLinkedIssueNumbersFromPrs(prs);
    expect([...linked].sort((a, b) => a - b)).toEqual([
      11, 12, 13, 14, 15, 16, 17, 18, 19, 42, 71, 205, 363,
    ]);
    expect(linked.has(500)).toBe(false);
    expect(linked.has(999)).toBe(false);
    expect(linked.has(777)).toBe(false);
    expect(linked.has(1)).toBe(false);
    expect(linked.has(2)).toBe(false);
    expect(linked.has(3)).toBe(false);
    expect(linked.has(2026)).toBe(false);
    expect(linked.has(12)).toBe(true); // from PR 500 title (#12)
    expect(linked.has(27)).toBe(false);
    expect(linked.has(22)).toBe(false);
  });
});

describe('selectNextIssue', () => {
  const issues: GhOpenIssue[] = [
    makeIssue({
      number: 1,
      title: 'Old bug',
      labels: [{ name: 'Bug' }],
      createdAt: '2026-12-01T10:00:00Z',
    }),
    makeIssue({
      number: 2,
      title: 'Wontfix task',
      labels: [{ name: 'bug' }, { name: 'Blocked' }],
      createdAt: '2026-12-02T10:00:00Z',
    }),
    makeIssue({
      number: 3,
      title: 'Feature with keyword WIP',
      body: 'Do not pick yet',
      labels: [{ name: 'bug' }],
      createdAt: '2026-12-03T10:00:00Z',
    }),
    makeIssue({
      number: 4,
      title: 'Assigned issue',
      labels: [{ name: 'bug' }],
      assignees: [{ login: 'Alice' }],
      milestone: { title: 'V1.0' },
      createdAt: '2026-12-04T10:00:00Z',
    }),
    makeIssue({
      number: 5,
      title: 'Open PR issue',
      labels: [{ name: 'bug' }],
      createdAt: '2026-12-05T10:00:00Z',
    }),
    makeIssue({
      number: 6,
      title: 'Fresh eligible bug',
      labels: [{ name: 'bug' }],
      milestone: { title: 'v1.0' },
      createdAt: '2026-12-06T10:00:00Z',
    }),
  ];

  const openPrs: GhOpenPr[] = [
    { number: 90, title: 'Fix #5', headRefName: 'fix/5-pr' },
  ];

  it('applies excludeNumbers, inFlight, open PRs, labels, keywords, assignee, and milestone filters', () => {
    const res = selectNextIssue(
      issues,
      openPrs,
      {
        includeLabels: ['bug'],
        excludeLabels: ['blocked'],
        excludeKeywords: ['wip'],
        excludeNumbers: [1],
        assignee: 'none',
        milestone: 'V1.0',
      },
      new Set<number>(),
    );
    expect(res).toMatchObject({
      selected: issues[5],
      totalOpen: 6,
      skippedCount: 5,
      eligibleCount: 1,
    });

    const skippedInFlight = selectNextIssue(
      issues,
      openPrs,
      {
        includeLabels: ['bug'],
        excludeLabels: ['blocked'],
        excludeKeywords: ['wip'],
        excludeNumbers: [1],
        assignee: 'none',
        milestone: 'V1.0',
      },
      new Set<number>([6]),
    );
    expect(skippedInFlight.selected).toBeNull();
    expect(skippedInFlight.eligibleCount).toBe(0);
    expect(skippedInFlight.skippedCount).toBe(6);
    expect(formatSkipReasons(skippedInFlight.skipReasons)).toBe(
      '1 excluded by number, 1 already taken by another chat, 1 with an open PR, 1 not matching labels, 1 with an excluded keyword, 1 not matching assignee',
    );
  });

  it('filters by specific assignee case-insensitively and allows open PRs when skipWithOpenPr is false', () => {
    const assigned = selectNextIssue(issues, openPrs, { assignee: 'alice' });
    expect(assigned.selected?.number).toBe(4);

    const includePr = selectNextIssue(issues, openPrs, {
      skipWithOpenPr: false,
      excludeNumbers: [1, 2, 3, 4],
      order: 'oldest',
    });
    expect(includePr.selected?.number).toBe(5);
  });

  it('sorts deterministically by oldest (default) and newest with number tie-break and invalid dates last', () => {
    const sameTime = [
      makeIssue({ number: 30, createdAt: '2026-12-01T10:00:00Z' }),
      makeIssue({ number: 10, createdAt: '2026-12-01T10:00:00Z' }),
      makeIssue({ number: 20, createdAt: '2026-12-02T10:00:00Z' }),
    ];
    expect(selectNextIssue(sameTime, [], {}).selected?.number).toBe(10);
    expect(selectNextIssue(sameTime, [], { order: 'newest' }).selected?.number).toBe(20);
    expect(
      selectNextIssue(
        [
          makeIssue({ number: 10, createdAt: '2026-12-01T10:00:00Z' }),
          makeIssue({ number: 30, createdAt: '2026-12-01T10:00:00Z' }),
        ],
        [],
        { order: 'newest' },
      ).selected?.number,
    ).toBe(30);

    const withInvalid = [
      makeIssue({ number: 1, createdAt: 'not-a-date' }),
      makeIssue({ number: 2, createdAt: '2026-12-05T10:00:00Z' }),
    ];
    expect(selectNextIssue(withInvalid, [], { order: 'oldest' }).selected?.number).toBe(2);
    expect(selectNextIssue(withInvalid, [], { order: 'newest' }).selected?.number).toBe(2);
  });

  it('guards against nullish label/assignee entries from gh JSON', () => {
    const dirtyIssue = makeIssue({
      number: 77,
      labels: [null as unknown as { name: string }, { name: 'Bug' }],
      assignees: [null as unknown as { login: string }, { login: 'Bob' }],
    });
    expect(
      selectNextIssue([dirtyIssue], [], { includeLabels: ['bug'], assignee: 'bob' }).selected
        ?.number,
    ).toBe(77);
    expect(buildIssueWorkerPrompt(dirtyIssue, '', {})).toContain('Labels: Bug');
  });
});

describe('buildIssueWorkerPrompt', () => {
  it('builds structured default prompt and appends basePrompt when provided', () => {
    const issue = makeIssue({
      number: 42,
      title: 'Fix login crash',
      body: 'Steps to reproduce...',
      labels: [{ name: 'bug' }, { name: 'p1' }],
    });
    const prompt = buildIssueWorkerPrompt(issue, 'Write unit tests first.', {});
    expect(prompt).toContain('#42: Fix login crash');
    expect(prompt).toContain(issue.url);
    expect(prompt).toContain('Labels: bug, p1');
    expect(prompt).toContain('Steps to reproduce...');
    expect(prompt).toContain('## Additional Instructions\nWrite unit tests first.');
  });

  it('renders custom template in a single pass so issue body tokens are never re-interpolated', () => {
    const issue = makeIssue({
      number: 7,
      title: 'Real Title',
      body: 'Literal tokens: {{title}} {{number}} {{url}} {{labels}}',
      labels: [{ name: 'enhancement' }],
    });
    const prompt = buildIssueWorkerPrompt(issue, 'Extra instruction', {
      promptTemplate: 'Issue {{number}} ({{labels}}): {{title}}\n{{body}}\n{{url}}',
    });
    expect(prompt).toBe(
      `Issue 7 (enhancement): Real Title\nLiteral tokens: {{title}} {{number}} {{url}} {{labels}}\n${issue.url}\n\nExtra instruction`,
    );
  });

  it('truncates oversized issue bodies cleanly with a [truncated] marker', () => {
    const longBody = 'x'.repeat(MAX_ISSUE_BODY_CHARS + 500);
    const issue = makeIssue({ number: 9, body: longBody });
    const prompt = buildIssueWorkerPrompt(issue, '', {});
    expect(prompt).toContain('[truncated]');
    expect(prompt).not.toContain('x'.repeat(MAX_ISSUE_BODY_CHARS + 1));
  });
});

describe('createIssueWorkerPreflight', () => {
  const baseJob = (overrides?: Partial<ScheduleJob>): ScheduleJob => ({
    id: 'job-1',
    name: 'Issue worker',
    trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
    action: {
      kind: 'new_session',
      cwd: '/tmp/repo',
      agent: 'claude',
      prompt: '',
      issueWorker: { enabled: true },
    },
    missedPolicy: 'skip',
    status: 'waiting_quota',
    createdAt: '2026-12-14T10:00:00Z',
    updatedAt: '2026-12-14T10:00:00Z',
    runCount: 0,
    ...overrides,
  });

  it('returns ok immediately without invoking gh when issueWorker is not enabled', async () => {
    const runGh = vi.fn<GhRunner>();
    const preflight = createIssueWorkerPreflight({ runGh });
    const res = await preflight({
      job: baseJob({
        action: { kind: 'new_session', cwd: '/tmp/repo', agent: 'claude', prompt: 'hi' },
      }),
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });
    expect(res).toEqual({ ok: true });
    expect(runGh).not.toHaveBeenCalled();
  });

  it('handles zero eligible issues and gh errors without throwing', async () => {
    const runGhEmpty = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'issue') return JSON.stringify([makeIssue({ number: 5 })]);
      return JSON.stringify([{ number: 90, title: 'Fix #5' }]);
    });
    const preflightEmpty = createIssueWorkerPreflight({ runGh: runGhEmpty });
    const emptyRes = await preflightEmpty({
      job: baseJob(),
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });
    expect(emptyRes).toEqual({
      ok: false,
      reason: 'No eligible open issues (checked 1, skipped 1)',
      code: 'no_eligible_issues',
      detail: '1 with an open PR',
      skippedIssues: [{ number: 5, title: 'Issue 5', reason: 'open_pr', prNumber: 90 }],
      nextWakeupMs: DEFAULT_NO_ISSUE_RETRY_MS,
    });

    const runGhFail = vi.fn<GhRunner>(async () => {
      throw new Error('gh auth\nlogin required');
    });
    const preflightFail = createIssueWorkerPreflight({ runGh: runGhFail });
    const failRes = await preflightFail({
      job: baseJob({
        action: {
          kind: 'new_session',
          cwd: '/tmp/repo',
          agent: 'claude',
          prompt: '',
          issueWorker: { noIssueRetryMs: 20 * 60_000 },
        },
      }),
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.reason).toBe('Issue pre-flight failed: gh auth login required');
      expect(failRes.nextWakeupMs).toBe(5 * 60 * 1000);
    }
  });

  it('passes --repo, defaults worktree to true, and respects explicit worktree: false', async () => {
    const runGh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'issue') return JSON.stringify([makeIssue({ number: 33, title: 'Ship it' })]);
      return JSON.stringify([]);
    });
    const preflight = createIssueWorkerPreflight({ runGh });

    const resDefault = await preflight({
      job: baseJob({
        action: {
          kind: 'new_session',
          cwd: '/tmp/repo',
          agent: 'claude',
          prompt: 'Follow repo rules.',
          issueWorker: { repo: 'acme/demo' },
        },
      }),
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });

    expect(runGh).toHaveBeenCalledTimes(2);
    expect(runGh.mock.calls[0][0]).toContain('--repo');
    expect(runGh.mock.calls[0][0]).toContain('acme/demo');
    expect(runGh.mock.calls[1][0]).toContain('--repo');
    expect(runGh.mock.calls[1][0]).toContain('acme/demo');
    expect(resDefault.ok).toBe(true);
    if (resDefault.ok) {
      expect(resDefault.worktree).toBe(true);
      expect(resDefault.issueNumber).toBe(33);
      expect(resDefault.issueTitle).toBe('Ship it');
      expect(resDefault.prompt).toContain('Work on GitHub issue #33: Ship it');
      expect(resDefault.prompt).toContain('Follow repo rules.');
    }

    const resNoWorktree = await preflight({
      job: baseJob({
        action: {
          kind: 'new_session',
          cwd: '/tmp/repo',
          agent: 'claude',
          prompt: '',
          worktree: false,
          issueWorker: { skipWithOpenPr: false },
        },
      }),
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });
    expect(resNoWorktree.ok).toBe(true);
    if (resNoWorktree.ok) {
      expect(resNoWorktree.worktree).toBe(false);
    }
    expect(runGh).toHaveBeenCalledTimes(3); // skipped gh pr list
  });
});

describe('issueWorker validation', () => {
  it('allows empty/omitted action.prompt when issueWorker is enabled and rejects it when disabled', () => {
    const validOmitted = validateAction({
      kind: 'new_session',
      cwd: '/repo',
      agent: 'claude',
      issueWorker: { repo: 'acme/repo' },
    });
    expect(validOmitted.ok).toBe(true);
    if (validOmitted.ok && validOmitted.value.kind === 'new_session') {
      expect(validOmitted.value.prompt).toBe('');
    }

    const disabledEmptyPrompt = validateAction({
      kind: 'new_session',
      cwd: '/repo',
      agent: 'claude',
      prompt: '',
      issueWorker: { enabled: false },
    });
    expect(disabledEmptyPrompt.ok).toBe(false);
  });

  it('rejects unsafe repo/assignee flags, bad excludeNumbers, invalid order, and out-of-bounds retryMs', () => {
    expect(validateIssueWorkerConfig({ repo: '--evil/repo' }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ repo: '-evil/repo' }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ repo: 'not-a-repo' }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ assignee: '--admin' }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ excludeNumbers: [0] }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ excludeNumbers: [-5] }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ excludeNumbers: [1.5] }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ order: 'random' }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ noIssueRetryMs: MIN_NO_ISSUE_RETRY_MS - 1 }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ noIssueRetryMs: MAX_NO_ISSUE_RETRY_MS + 1 }).ok).toBe(false);
    expect(validateIssueWorkerConfig({ noIssueRetryMs: MIN_NO_ISSUE_RETRY_MS }).ok).toBe(true);
    expect(validateIssueWorkerConfig({ noIssueRetryMs: MAX_NO_ISSUE_RETRY_MS }).ok).toBe(true);
  });

  it('rejects enabled issueWorker on non-quota_paced triggers', () => {
    expect(
      validateQuotaPacedAction(
        { kind: 'interval', everyMs: 60_000 },
        {
          kind: 'new_session',
          cwd: '/repo',
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      ).ok,
    ).toBe(false);
    expect(
      validateQuotaPacedAction(
        { kind: 'interval', everyMs: 60_000 },
        {
          kind: 'new_session',
          cwd: '/repo',
          agent: 'claude',
          prompt: 'hi',
          issueWorker: { enabled: false },
        },
      ).ok,
    ).toBe(true);
  });
});

describe('SchedulerService issueWorker integration', () => {
  let tmpDir: string;
  let storePath: string;
  let repoDir: string;
  let currentTimeMs: number;
  let quotaState: QuotaResponse;
  let sessionCounter: number;
  let eventHooks: Set<SessionEventHook>;
  let sessionManager: {
    createSession: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    queueOrSend: ReturnType<typeof vi.fn>;
    addEventHook: ReturnType<typeof vi.fn>;
    addSessionRemovedHook: ReturnType<typeof vi.fn>;
    cancelTurn: ReturnType<typeof vi.fn>;
    hasRunningAgent: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-issue-worker-'));
    storePath = path.join(tmpDir, 'schedules.json');
    repoDir = path.join(tmpDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    currentTimeMs = Date.parse('2026-12-14T10:00:00Z');
    quotaState = makeQuota();
    sessionCounter = 0;
    eventHooks = new Set();

    sessionManager = {
      createSession: vi.fn(async () => {
        sessionCounter += 1;
        return { sessionId: `sess-${sessionCounter}` } as CreateSessionResponse;
      }),
      sendMessage: vi.fn(),
      queueOrSend: vi.fn(),
      addEventHook: vi.fn((hook: SessionEventHook) => {
        eventHooks.add(hook);
        return () => eventHooks.delete(hook);
      }),
      addSessionRemovedHook: vi.fn(() => () => {}),
      cancelTurn: vi.fn(() => true),
      hasRunningAgent: vi.fn(() => false),
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function emitTurnComplete(sessionId: string, agent: AgentType) {
    const ev: StreamEventPayload = { type: 'turn_complete' };
    for (const hook of [...eventHooks]) {
      hook({ sessionId, agent, cwd: repoDir }, ev);
    }
  }

  it('defers with noIssueRetryMs and spawns zero sessions when no eligible issues exist', async () => {
    const runGh = vi.fn<GhRunner>(async () => JSON.stringify([]));
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota: vi.fn(async () => quotaState) },
      sessionManager,
      preflight: createIssueWorkerPreflight({ runGh }),
    });
    svc.start();

    const retryMs = 20 * 60_000;
    const job = await svc.createJob({
      name: 'Empty repo worker',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'claude',
        prompt: '',
        issueWorker: { noIssueRetryMs: retryMs },
      },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(sessionManager.createSession).not.toHaveBeenCalled();
    const updated = svc.getJob(job.id)!;
    expect(updated.quotaStatus?.reason).toBe('No eligible open issues (checked 0, skipped 0)');
    expect(updated.nextRunAt).toBe(new Date(currentTimeMs + retryMs).toISOString());
    svc.stop();
  });

  it('enforces strict per-repo lock even when worktree is enabled, records issue metadata, and rejects switching trigger away from quota_paced', async () => {
    const issues = [
      makeIssue({ number: 10, title: 'First bug', createdAt: '2026-12-01T10:00:00Z' }),
      makeIssue({ number: 20, title: 'Second bug', createdAt: '2026-12-02T10:00:00Z' }),
    ];
    const runGh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'issue') return JSON.stringify(issues);
      return JSON.stringify([]);
    });
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota: vi.fn(async () => quotaState) },
      sessionManager,
      preflight: createIssueWorkerPreflight({ runGh }),
    });
    svc.start();

    const jobA = await svc.createJob({
      name: 'Worker Claude',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }], maxConcurrentGlobal: 2 },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'claude',
        prompt: 'Keep PR small.',
        issueWorker: { repo: 'acme/repo' },
      },
    });
    const jobB = await svc.createJob({
      name: 'Worker Gemini',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'agy:gemini', model: 'gemini-2.5-pro' }], maxConcurrentGlobal: 2 },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'agy',
        prompt: 'Keep PR small.',
        issueWorker: { repo: 'acme/repo' },
      },
    });

    await svc.pollQuotaNow();
    await svc.waitForIdle();

    expect(sessionManager.createSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.createSession.mock.calls[0][0]).toMatchObject({ worktree: true });

    const launchedJob = svc.getJob(jobA.id)!.status === 'running' ? jobA : jobB;
    const deferredJob = launchedJob.id === jobA.id ? jobB : jobA;
    const run = svc.getRuns(launchedJob.id)[0];
    expect(run.issueNumber).toBe(10);
    expect(run.issueTitle).toBe('First bug');
    expect(run.decisionSummary).toContain('#10');
    expect(svc.getJob(deferredJob.id)!.quotaStatus?.reason).toBe(
      'Another autonomous run is already active for this repository',
    );
    expect(sessionManager.sendMessage.mock.calls[0][1]).toContain(
      'Work on GitHub issue #10: First bug',
    );

    await expect(
      svc.updateJob(deferredJob.id, { trigger: { kind: 'interval', everyMs: 60_000 } }),
    ).rejects.toThrow(ScheduleValidationError);

    emitTurnComplete(run.sessionId!, launchedJob.id === jobA.id ? 'claude' : 'agy');
    svc.stop();
  });

  it('guards against concurrent runNow/pollQuotaNow preflight races and refreshes decision after await', async () => {
    const otherRepoDir = path.join(tmpDir, 'other-repo');
    await fs.mkdir(otherRepoDir, { recursive: true });

    let releasePreflight!: () => void;
    const preflightStarted = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let resolveDeferred!: () => void;
    const preflightGate = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });

    const runGh = vi.fn<GhRunner>(async (args, cwd) => {
      if (cwd === repoDir && args[0] === 'issue') {
        releasePreflight();
        await preflightGate;
        return JSON.stringify([makeIssue({ number: 88, title: 'Raced pick' })]);
      }
      if (args[0] === 'issue') return JSON.stringify([makeIssue({ number: 99, title: 'Other' })]);
      return JSON.stringify([]);
    });

    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota: vi.fn(async () => quotaState) },
      sessionManager,
      preflight: createIssueWorkerPreflight({ runGh }),
    });
    svc.start();

    const jobMain = await svc.createJob({
      name: 'Main worker',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }, { bucket: 'agy:gemini', model: 'gemini-2.5-pro' }],
        maxConcurrentGlobal: 2,
      },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'claude',
        prompt: '',
        issueWorker: { enabled: true },
      },
    });
    const jobSameRepo = await svc.createJob({
      name: 'Same repo worker',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini', model: 'gemini-2.5-pro' }],
        maxConcurrentGlobal: 2,
      },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'agy',
        prompt: '',
        issueWorker: { enabled: true },
      },
    });
    const jobOther = await svc.createJob({
      name: 'Other repo claude',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude' }],
        maxConcurrentGlobal: 2,
      },
      action: {
        kind: 'new_session',
        cwd: otherRepoDir,
        agent: 'claude',
        prompt: 'Take claude bucket',
      },
    });

    svc.pauseJob(jobOther.id);

    const runNowPromise = svc.runNow(jobMain.id);
    await preflightStarted;

    // Concurrent runNow on the same job or repo must be rejected immediately.
    await expect(svc.runNow(jobMain.id)).rejects.toThrow(ScheduleBusyError);
    await expect(svc.runNow(jobSameRepo.id)).rejects.toThrow(
      'Another autonomous run preflight is already active for this repository',
    );
    // pollQuotaNow must also defer while preflight is in flight on the same repo.
    const callsBeforePoll = runGh.mock.calls.length;
    await svc.pollQuotaNow();
    expect(runGh.mock.calls.length).toBe(callsBeforePoll);
    expect(svc.getJob(jobSameRepo.id)!.quotaStatus?.reason).toBe(
      'Another autonomous run is already active for this repository',
    );

    // While jobMain awaits preflight, jobOther takes the claude bucket.
    const otherRun = await svc.runNow(jobOther.id);
    await svc.waitForIdle();
    expect(otherRun.selectedBucket).toBe('claude');

    // Releasing preflight should recompute decision and launch on agy:gemini (not busy claude).
    resolveDeferred();
    const mainRun = await runNowPromise;
    await svc.waitForIdle();
    expect(mainRun.selectedBucket).toBe('agy:gemini');
    expect(mainRun.issueNumber).toBe(88);

    emitTurnComplete(otherRun.sessionId!, 'claude');
    emitTurnComplete(mainRun.sessionId!, 'agy');
    svc.stop();
  });

  it('runs preflight on manual runNow and rejects cleanly when zero eligible issues exist', async () => {
    let openIssues: GhOpenIssue[] = [];
    const runGh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'issue') return JSON.stringify(openIssues);
      return JSON.stringify([]);
    });
    const svc = new SchedulerService({
      storePath,
      now: () => currentTimeMs,
      quotaService: { getQuota: vi.fn(async () => quotaState) },
      sessionManager,
      preflight: createIssueWorkerPreflight({ runGh }),
    });
    svc.start();

    const job = await svc.createJob({
      name: 'Manual issue worker',
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      action: {
        kind: 'new_session',
        cwd: repoDir,
        agent: 'claude',
        prompt: '',
        issueWorker: { enabled: true },
      },
    });

    await expect(svc.runNow(job.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ScheduleBusyError && err.code === 'no_eligible_issues',
    );
    expect(svc.getJob(job.id)!.quotaStatus?.reason).toBe(
      'No eligible open issues (checked 0, skipped 0)',
    );
    expect(sessionManager.createSession).not.toHaveBeenCalled();

    openIssues = [makeIssue({ number: 55, title: 'Manual pick' })];
    const run = await svc.runNow(job.id);
    await svc.waitForIdle();
    expect(run.issueNumber).toBe(55);
    expect(run.issueTitle).toBe('Manual pick');
    expect(run.decisionSummary).toContain('#55');
    expect(sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ worktree: true }),
    );
    expect(sessionManager.sendMessage).toHaveBeenCalledWith(
      'sess-1',
      expect.stringContaining('Work on GitHub issue #55: Manual pick'),
      undefined,
      'scheduler',
    );
    svc.stop();
  });

  describe('issues still held by an earlier run', () => {
    const worktree = (n: number) => path.join(tmpDir, `worktree-${n}`);

    async function setup(useWorktrees = true) {
      const issues = [makeIssue({ number: 10 }), makeIssue({ number: 20 })];
      const runGh = vi.fn<GhRunner>(async (args) =>
        JSON.stringify(args[0] === 'issue' ? issues : []),
      );
      sessionManager.createSession.mockImplementation(async () => {
        sessionCounter += 1;
        const worktreePath = useWorktrees ? worktree(sessionCounter) : undefined;
        if (worktreePath) await fs.mkdir(worktreePath);
        return { sessionId: `sess-${sessionCounter}`, worktreePath } as CreateSessionResponse;
      });
      const hasUnpublishedWork = vi.fn(async (_cwd: string) => false);
      const liveSessions = new Set<string>();
      const create = () =>
        new SchedulerService({
          storePath,
          now: () => currentTimeMs,
          quotaService: { getQuota: vi.fn(async () => quotaState) },
          sessionManager: {
            ...sessionManager,
            getSessionCwd: (id: string) => (liveSessions.has(id) ? repoDir : null),
          },
          preflight: createIssueWorkerPreflight({ runGh }),
          hasUnpublishedWork,
        });
      const svc = create();
      svc.start();
      const job = await svc.createJob({
        name: 'Worker',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: repoDir,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });
      const first = await svc.runNow(job.id);
      await svc.waitForIdle();
      expect(first.issueNumber).toBe(10);
      return { svc, job, hasUnpublishedWork, liveSessions, create };
    }

    async function finish(svc: SchedulerService, sessionId: string, ev: StreamEventPayload) {
      for (const hook of [...eventHooks]) hook({ sessionId, agent: 'claude', cwd: repoDir }, ev);
      await svc.waitForIdle();
    }
    const completed: StreamEventPayload = { type: 'turn_complete' };
    const stopped: StreamEventPayload = { type: 'status_change', status: 'idle' };

    it('does not pick the issue of a completed run again, even after a restart', async () => {
      const { svc, job, create } = await setup();
      await finish(svc, 'sess-1', completed);
      svc.stop();
      const restarted = create();
      restarted.start();
      expect((await restarted.runNow(job.id)).issueNumber).toBe(20);
      await restarted.waitForIdle();
      restarted.stop();
    });

    it('applies the same rule to automatic runs', async () => {
      const { svc, job } = await setup();
      await finish(svc, 'sess-1', completed);
      currentTimeMs += 3 * 60 * 60_000;
      await svc.pollQuotaNow();
      await svc.waitForIdle();
      expect(svc.getRuns(job.id)[0].issueNumber).toBe(20);
      svc.stop();
    });

    it('releases the issue once the worktree is removed', async () => {
      const { svc, job } = await setup();
      await finish(svc, 'sess-1', completed);
      await fs.rm(worktree(1), { recursive: true });
      expect((await svc.runNow(job.id)).issueNumber).toBe(10);
      await svc.waitForIdle();
      svc.stop();
    });

    it('retries a failed run unless its worktree holds unpublished work', async () => {
      const { svc, job, hasUnpublishedWork } = await setup();
      await finish(svc, 'sess-1', stopped);
      expect((await svc.runNow(job.id)).issueNumber).toBe(10);
      await svc.waitForIdle();
      await finish(svc, 'sess-2', stopped);
      hasUnpublishedWork.mockImplementation(async (cwd) => cwd === worktree(2));
      expect((await svc.runNow(job.id)).issueNumber).toBe(20);
      await svc.waitForIdle();
      svc.stop();
    });

    it('without a worktree holds the issue only while the chat is live', async () => {
      const { svc, job, liveSessions, hasUnpublishedWork } = await setup(false);
      liveSessions.add('sess-1');
      await finish(svc, 'sess-1', completed);
      const second = await svc.runNow(job.id);
      await svc.waitForIdle();
      expect(second.issueNumber).toBe(20);
      await finish(svc, 'sess-2', stopped);
      liveSessions.clear();
      expect((await svc.runNow(job.id)).issueNumber).toBe(10);
      await svc.waitForIdle();
      expect(hasUnpublishedWork).not.toHaveBeenCalled();
      svc.stop();
    });

    it('lists held issues across all four reasons with expected metadata and sorting', async () => {
      const { svc, job, hasUnpublishedWork, liveSessions } = await setup();
      // Issue 10 completed with worktree (sess-1), let's add a sentinel file to verify preservation.
      await fs.writeFile(path.join(worktree(1), 'wip.txt'), 'keep me');
      await finish(svc, 'sess-1', completed);

      // Start issue 20 and leave it in progress (sess-2).
      currentTimeMs += 3 * 60 * 60_000;
      const second = await svc.runNow(job.id);
      await svc.waitForIdle();
      expect(second.issueNumber).toBe(20);

      // Check in_progress + completed_worktree.
      const mid = await svc.getHeldIssues(job.id);
      expect(mid?.heldIssues.map((h) => [h.issueNumber, h.reason, h.releasable, h.hasUnpublishedWork])).toEqual([
        [20, 'in_progress', false, false],
        [10, 'completed_worktree', true, false],
      ]);
      expect(mid?.heldIssues[0].worktreePath).toBe(worktree(2));
      expect(mid?.heldIssues[0].sessionId).toBe('sess-2');
      expect(mid?.heldIssues[0].jobId).toBe(job.id);
      expect(mid?.heldIssues[0].jobName).toBe('Worker');

      // Block releasing in_progress issue.
      await expect(svc.releaseHeldIssue(job.id, 20)).rejects.toMatchObject({
        code: 'in_progress',
      });

      // Fail issue 20 with dirty worktree -> unpublished_work.
      hasUnpublishedWork.mockImplementation(async (cwd) => cwd === worktree(2));
      await finish(svc, 'sess-2', stopped);
      const afterFail = await svc.getHeldIssues(job.id);
      expect(afterFail?.heldIssues.map((h) => [h.issueNumber, h.reason, h.releasable, h.hasUnpublishedWork])).toEqual([
        [20, 'unpublished_work', true, true],
        [10, 'completed_worktree', true, false],
      ]);

      // Release issue 20 requires confirmation, then succeeds and keeps worktree on disk.
      await expect(svc.releaseHeldIssue(job.id, 20)).rejects.toMatchObject({
        code: 'unpublished_work_confirmation_required',
      });
      const rel20 = await svc.releaseHeldIssue(job.id, 20, { confirmUnpublished: true });
      expect(rel20.released).toBe(true);
      expect(rel20.issueNumber).toBe(20);
      expect(rel20.heldIssues.map((h) => h.issueNumber)).toEqual([10]);
      await expect(fs.stat(worktree(2))).resolves.toBeDefined();

      // Releasing a non-held issue returns released: false.
      const relNone = await svc.releaseHeldIssue(job.id, 999);
      expect(relNone.released).toBe(false);
      expect(relNone.heldIssues.map((h) => h.issueNumber)).toEqual([10]);

      // Missing job returns null.
      expect(await svc.getHeldIssues('missing-job')).toBeNull();
      svc.stop();
    });

    it('lists and releases a live_chat hold when no worktree exists', async () => {
      const { svc, job, liveSessions } = await setup(false);
      liveSessions.add('sess-1');
      await finish(svc, 'sess-1', completed);

      const liveHeld = await svc.getHeldIssues(job.id);
      expect(liveHeld?.heldIssues).toHaveLength(1);
      expect(liveHeld?.heldIssues[0]).toMatchObject({
        issueNumber: 10,
        reason: 'live_chat',
        hasUnpublishedWork: false,
        releasable: true,
        sessionId: 'sess-1',
      });
      expect(liveHeld?.heldIssues[0].worktreePath).toBeUndefined();

      const released = await svc.releaseHeldIssue(job.id, 10);
      expect(released).toEqual({ released: true, issueNumber: 10, heldIssues: [] });
      expect((await svc.getHeldIssues(job.id))?.heldIssues).toEqual([]);
      svc.stop();
    });

    it('requires confirmation to release a completed run with unpublished work and preserves the worktree', async () => {
      const { svc, job, hasUnpublishedWork } = await setup();
      const marker = path.join(worktree(1), 'unpushed.txt');
      await fs.writeFile(marker, 'important work');
      hasUnpublishedWork.mockImplementation(async (cwd) => cwd === worktree(1));
      await finish(svc, 'sess-1', completed);

      const listed = await svc.getHeldIssues(job.id);
      expect(listed?.heldIssues).toHaveLength(1);
      expect(listed?.heldIssues[0]).toMatchObject({
        issueNumber: 10,
        reason: 'completed_worktree',
        hasUnpublishedWork: true,
        releasable: true,
        worktreePath: worktree(1),
      });

      await expect(svc.releaseHeldIssue(job.id, 10)).rejects.toMatchObject({
        code: 'unpublished_work_confirmation_required',
      });
      const res = await svc.releaseHeldIssue(job.id, 10, { confirmUnpublished: true });
      expect(res).toEqual({ released: true, issueNumber: 10, heldIssues: [] });
      expect(await fs.readFile(marker, 'utf8')).toBe('important work');
      svc.stop();
    });

    it('releases cross-job holds on the same cwd, persists releasedAt across restart, and re-holds on a new run', async () => {
      const { svc, job, hasUnpublishedWork, create } = await setup();
      await finish(svc, 'sess-1', completed);

      // Second job sharing the exact same repoDir.
      const jobB = await svc.createJob({
        name: 'Worker B',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: repoDir,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });
      // Inject a dirty failed run for issue 10 on jobB directly into store and restart.
      const dirtyWt = worktree(99);
      await fs.mkdir(dirtyWt);
      const saved = JSON.parse(await fs.readFile(storePath, 'utf8')) as {
        runs: Record<string, Array<Record<string, unknown>>>;
      };
      saved.runs[jobB.id] = [
        {
          id: 'run-b-1',
          jobId: jobB.id,
          status: 'failed',
          triggeredAt: new Date(currentTimeMs - 10_000).toISOString(),
          completedAt: new Date(currentTimeMs - 5_000).toISOString(),
          triggerReason: 'manual',
          issueNumber: 10,
          worktreePath: dirtyWt,
        },
      ];
      // Also attach a non-numeric releasedAt on a synthetic run to verify store sanitization.
      saved.runs[job.id].push({
        id: 'run-bad-rel',
        jobId: job.id,
        status: 'failed',
        triggeredAt: new Date(currentTimeMs - 20_000).toISOString(),
        completedAt: new Date(currentTimeMs - 15_000).toISOString(),
        triggerReason: 'manual',
        issueNumber: 30,
        releasedAt: 'not-a-number',
      });
      await fs.writeFile(storePath, JSON.stringify(saved, null, 2));
      svc.stop();

      const reloaded = create();
      reloaded.start();
      hasUnpublishedWork.mockImplementation(async (cwd) => cwd === dirtyWt);

      const events: Array<{ type: string; run?: { id: string; releasedAt?: number }; job?: { id: string } }> = [];
      const unsub = reloaded.subscribe((ev) => {
        if (ev.type === 'run_updated' || ev.type === 'job_updated') {
          events.push(ev as { type: string; run?: { id: string; releasedAt?: number }; job?: { id: string } });
        }
      });

      // Cross-job dedup: jobA's completed run (newer or older) merged with jobB's dirty unpublished_work.
      const before = await reloaded.getHeldIssues(job.id);
      expect(before?.heldIssues).toHaveLength(1);
      expect(before?.heldIssues[0].issueNumber).toBe(10);
      expect(before?.heldIssues[0].hasUnpublishedWork).toBe(true);
      expect(reloaded.getRuns(job.id).find((r) => r.id === 'run-bad-rel')?.releasedAt).toBeUndefined();

      // Releasing from jobA requires confirmation due to jobB's dirty run.
      await expect(reloaded.releaseHeldIssue(job.id, 10)).rejects.toMatchObject({
        code: 'unpublished_work_confirmation_required',
      });
      const released = await reloaded.releaseHeldIssue(job.id, 10, { confirmUnpublished: true });
      expect(released.released).toBe(true);
      expect(released.heldIssues).toEqual([]);
      expect(events.filter((e) => e.type === 'run_updated')).toHaveLength(2);
      expect(events.some((e) => e.type === 'job_updated' && e.job?.id === job.id)).toBe(true);
      unsub();

      // Survives restart: releasedAt is persisted numerically and issue 10 is picked again.
      reloaded.stop();
      const afterRestart = create();
      afterRestart.start();
      expect((await afterRestart.getHeldIssues(job.id))?.heldIssues).toEqual([]);
      const run1 = afterRestart.getRuns(job.id).find((r) => r.issueNumber === 10);
      expect(typeof run1?.releasedAt).toBe('number');
      const runB1 = afterRestart.getRuns(jobB.id).find((r) => r.id === 'run-b-1');
      expect(typeof runB1?.releasedAt).toBe('number');

      // Subsequent run picks issue 10 again and holds it without releasedAt.
      const next = await afterRestart.runNow(job.id);
      await afterRestart.waitForIdle();
      expect(next.issueNumber).toBe(10);
      expect(next.releasedAt).toBeUndefined();
      const reheld = await afterRestart.getHeldIssues(job.id);
      expect(reheld?.heldIssues).toHaveLength(1);
      expect(reheld?.heldIssues[0]).toMatchObject({
        issueNumber: 10,
        reason: 'in_progress',
        releasable: false,
      });

      afterRestart.stop();
    });

    it('returns empty heldIssues for non-issue-worker jobs', async () => {
      const { svc } = await setup();
      const shellJob = await svc.createJob({
        name: 'Shell',
        trigger: { kind: 'interval', everyMs: 60_000 },
        action: { kind: 'shell', cwd: repoDir, command: 'echo ok' },
      });
      expect(await svc.getHeldIssues(shellJob.id)).toEqual({ heldIssues: [] });
      expect(await svc.releaseHeldIssue(shellJob.id, 10)).toEqual({
        released: false,
        issueNumber: 10,
        heldIssues: [],
      });
      svc.stop();
    });

    it('skips ghost run_updated when a sibling job is deleted mid-release', async () => {
      const { svc, job, create, hasUnpublishedWork } = await setup();
      await finish(svc, 'sess-1', completed);

      const sibling = await svc.createJob({
        name: 'Sibling',
        trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
        action: {
          kind: 'new_session',
          cwd: repoDir,
          agent: 'claude',
          prompt: '',
          issueWorker: { enabled: true },
        },
      });
      const siblingWt = worktree(77);
      await fs.mkdir(siblingWt);
      const saved = JSON.parse(await fs.readFile(storePath, 'utf8')) as {
        runs: Record<string, Array<Record<string, unknown>>>;
      };
      saved.runs[sibling.id] = [
        {
          id: 'run-sibling-1',
          jobId: sibling.id,
          status: 'completed',
          triggeredAt: new Date(currentTimeMs - 10_000).toISOString(),
          completedAt: new Date(currentTimeMs - 5_000).toISOString(),
          triggerReason: 'manual',
          issueNumber: 10,
          worktreePath: siblingWt,
        },
      ];
      await fs.writeFile(storePath, JSON.stringify(saved, null, 2));
      svc.stop();

      const reloaded = create();
      reloaded.start();
      const events: Array<{ type: string; run?: { id: string } }> = [];
      const unsub = reloaded.subscribe((ev) => {
        if (ev.type === 'run_updated') {
          events.push(ev as { type: string; run?: { id: string } });
        }
      });

      let deleted = false;
      hasUnpublishedWork.mockImplementation(async (cwd) => {
        if (!deleted && cwd === siblingWt) {
          deleted = true;
          reloaded.deleteJob(sibling.id);
        }
        return false;
      });

      const res = await reloaded.releaseHeldIssue(job.id, 10);
      expect(deleted).toBe(true);
      expect(res.released).toBe(true);
      expect(events.map((e) => e.run?.id)).not.toContain('run-sibling-1');
      unsub();
      reloaded.stop();
    });

    it('returns released: false when the target job action changes mid-release', async () => {
      const { svc, job, hasUnpublishedWork } = await setup();
      await finish(svc, 'sess-1', completed);

      const events: string[] = [];
      const unsub = svc.subscribe((ev) => {
        if (ev.type === 'run_updated' || ev.type === 'job_updated') {
          events.push(ev.type);
        }
      });

      let mutated = false;
      hasUnpublishedWork.mockImplementation(async () => {
        if (!mutated) {
          mutated = true;
          await svc.updateJob(job.id, {
            action: {
              kind: 'new_session',
              cwd: repoDir,
              agent: 'claude',
              prompt: 'changed',
              issueWorker: { enabled: false },
            },
          });
          events.length = 0;
        }
        return false;
      });

      const res = await svc.releaseHeldIssue(job.id, 10);
      expect(res).toEqual({ released: false, issueNumber: 10, heldIssues: [] });
      expect(events).toEqual([]);
      unsub();
      svc.stop();
    });
  });
});

describe('hasUnpublishedWork', () => {
  it('detects uncommitted and unpushed changes, and nothing in a clean clone', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-unpublished-'));
    try {
      const origin = path.join(dir, 'origin');
      const clone = path.join(dir, 'clone');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          cwd,
          stdio: 'pipe',
        });
      await fs.mkdir(origin);
      git(origin, 'init', '-q');
      git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
      git(dir, 'clone', '-q', origin, clone);
      expect(await hasUnpublishedWork(clone)).toBe(false);

      await fs.writeFile(path.join(clone, 'a.txt'), 'a');
      expect(await hasUnpublishedWork(clone)).toBe(true);

      git(clone, 'add', '.');
      git(clone, 'commit', '-q', '-m', 'work');
      expect(await hasUnpublishedWork(clone)).toBe(true);
      git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/work');
      expect(await hasUnpublishedWork(clone)).toBe(false);

      expect(await hasUnpublishedWork(path.join(dir, 'missing'))).toBe(false);
      expect(await hasUnpublishedWork(dir)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
