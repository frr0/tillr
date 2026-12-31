import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateScheduleRequest, StreamEventPayload } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { FileExternalDecisionStore } from '../src/githubGuard/store.js';
import { createIssueWorkerPreflight, type GhRunner } from '../src/scheduler/issueWorker.js';
import { SchedulerService } from '../src/scheduler/scheduler.js';
import { validateAction } from '../src/scheduler/validation.js';
import { buildServer } from '../src/server.js';
import { ExternalGateStore } from '../src/sessions/externalGateStore.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const GUARDRAIL = '## GitHub guardrail';

function issue(number: number, login: string | undefined, extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: 'body',
    url: `https://github.com/acme/repo/issues/${number}`,
    createdAt: `2026-12-0${number}T10:00:00Z`,
    ...(login ? { author: { login } } : {}),
    ...extra,
  };
}

describe('external GitHub approvals in schedules', () => {
  let tmpDir: string;
  let storePath: string;
  let issues: unknown[];
  let prs: unknown[];
  let login: string | null;
  let sessionManager: any;
  let notificationStore: { push: ReturnType<typeof vi.fn> };
  let decisions: FileExternalDecisionStore;
  const services: SchedulerService[] = [];

  const identity = { login: async () => login };
  const runGh: GhRunner = async (args) => JSON.stringify(args[0] === 'issue' ? issues : prs);

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-extgh-')));
    storePath = path.join(tmpDir, 'schedules.json');
    issues = [];
    prs = [];
    login = 'Me';
    let n = 0;
    sessionManager = {
      createSession: vi.fn(async () => ({ sessionId: `s${++n}` })),
      sendMessage: vi.fn(),
      queueOrSend: vi.fn(),
      gateExternalGithub: vi.fn(),
    };
    notificationStore = { push: vi.fn() };
    decisions = new FileExternalDecisionStore(path.join(tmpDir, 'external-github.json'));
  });

  afterEach(async () => {
    for (const svc of services.splice(0)) svc.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function service(): SchedulerService {
    const svc = new SchedulerService({
      storePath,
      quotaService: {
        getQuota: vi.fn(async () => ({
          claude: { fiveHourRemaining: 80, weeklyRemaining: 90, updatedAt: new Date().toISOString() },
        })) as any,
      },
      sessionManager,
      notificationStore: notificationStore as any,
      githubIdentity: identity,
      externalDecisions: decisions,
      preflight: createIssueWorkerPreflight({ runGh, identity, decisions }),
    });
    services.push(svc);
    svc.start();
    return svc;
  }

  const workerRequest = (gated = true): CreateScheduleRequest => ({
    name: 'Worker',
    trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
    action: {
      kind: 'new_session',
      cwd: tmpDir,
      agent: 'claude',
      prompt: '',
      issueWorker: {},
      ...(gated ? { requireApprovalForExternalGithub: true } : {}),
    },
  });

  const preflight = () =>
    createIssueWorkerPreflight({ runGh, identity, decisions })({
      job: workerRequest() as any,
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });

  it('picks own issues first, with a case-insensitive login, and lists third-party PRs', async () => {
    issues = [issue(1, 'foo'), issue(2, 'ME')];
    prs = [
      { number: 7, title: 'Try', body: 'see issue', headRefName: 'feat/2-x', author: { login: 'bar' }, url: 'https://github.com/acme/repo/pull/7' },
    ];
    const res = await createIssueWorkerPreflight({ runGh, identity, decisions })({
      job: { ...workerRequest(), action: { ...workerRequest().action, issueWorker: { skipWithOpenPr: false } } } as any,
      trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] },
      decision: { shouldRun: true, selectedBucket: 'claude', reason: 'ok', candidates: [] },
      nowMs: 0,
    });
    expect(res).toMatchObject({ ok: true, issueNumber: 2, guardrailApplied: true });
    if (res.ok) expect(res.prompt).toContain('PR #7 "Try" by @bar');
  });

  it('treats a missing author or unknown login as external', async () => {
    issues = [issue(1, undefined)];
    expect(await preflight()).toMatchObject({ ok: false, code: 'external_approval_required' });
    issues = [issue(1, 'me')];
    login = null;
    expect(await preflight()).toMatchObject({ ok: false, code: 'external_approval_required' });
  });

  it('keeps one pending request across polls and restart, then runs after approval', async () => {
    issues = [issue(1, 'foo')];
    const svc = service();
    const job = await svc.createJob(workerRequest());
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    await svc.runNow(job.id).catch(() => {});
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(notificationStore.push).toHaveBeenCalledTimes(1);
    const pending = svc.getJob(job.id)!.pendingExternalApproval!;
    expect(pending).toMatchObject({ key: 'acme/repo#1', author: 'foo' });
    svc.stop();

    const restarted = service();
    expect(restarted.getJob(job.id)!.pendingExternalApproval).toEqual(pending);
    await expect(
      restarted.decideExternalApproval(job.id, { key: 'acme/repo#2', decision: 'approve' }),
    ).rejects.toMatchObject({ code: 'external_approval_not_pending' });
    await restarted.decideExternalApproval(job.id, { key: pending.key, decision: 'approve' });
    await restarted.pollQuotaNow();
    await restarted.waitForIdle();
    expect(sessionManager.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ requireApprovalForExternalGithub: true }),
    );
    expect(sessionManager.sendMessage.mock.calls[0][1]).toContain(GUARDRAIL);
    expect(restarted.getJob(job.id)!.pendingExternalApproval).toBeUndefined();
  });

  it('returns a copy of the pending approval and clears the quota cooldown on a decision', async () => {
    issues = [issue(1, 'foo')];
    const svc = service();
    const job = await svc.createJob(workerRequest());
    await vi.waitFor(() => expect(svc.getJob(job.id)?.pendingExternalApproval).toBeDefined());
    svc.getJob(job.id)!.pendingExternalApproval!.title = 'changed';
    expect(svc.getJob(job.id)!.pendingExternalApproval!.title).toBe('Issue 1');
    const cooldowns = (svc as any).quotaPacedCooldownUntilMs as Map<string, number>;
    cooldowns.set(job.id, Date.now() + 3_600_000);
    await svc.decideExternalApproval(job.id, { key: 'acme/repo#1', decision: 'reject' });
    expect(cooldowns.has(job.id)).toBe(false);
  });

  it('never asks again for a rejected issue and asks again when an approved body changes', async () => {
    issues = [issue(1, 'foo'), issue(2, 'bar')];
    const first = await preflight();
    expect(first).toMatchObject({ ok: false, pendingApproval: { number: 1 } });
    if (first.ok || !first.pendingApproval) throw new Error('expected pending');
    decisions.set(first.pendingApproval, 'rejected');
    const second = await preflight();
    expect(second).toMatchObject({ ok: false, pendingApproval: { number: 2 } });
    if (second.ok || !second.pendingApproval) throw new Error('expected pending');
    decisions.set(second.pendingApproval, 'approved', second.pendingApproval.contentHash);
    expect(await preflight()).toMatchObject({ ok: true, issueNumber: 2 });
    issues = [issue(1, 'foo'), issue(2, 'bar', { body: 'changed' })];
    expect(await preflight()).toMatchObject({ ok: false, pendingApproval: { number: 2 } });
  });

  it('leaves the option off unchanged', async () => {
    issues = [issue(1, 'foo')];
    const svc = service();
    await svc.createJob(workerRequest(false));
    await svc.pollQuotaNow();
    await svc.waitForIdle();
    expect(sessionManager.sendMessage.mock.calls[0][1]).not.toContain(GUARDRAIL);
    expect(sessionManager.createSession.mock.calls[0][0]).not.toHaveProperty('requireApprovalForExternalGithub');
  });

  it('adds the guardrail and the flag to plain and follow-up runs', async () => {
    const svc = service();
    const trigger = { kind: 'interval' as const, everyMs: 3_600_000 };
    const plain = await svc.createJob({
      name: 'plain',
      trigger,
      action: { kind: 'new_session', cwd: tmpDir, agent: 'claude', prompt: 'go', requireApprovalForExternalGithub: true },
    });
    await svc.runNow(plain.id);
    await svc.waitForIdle();
    expect(sessionManager.createSession.mock.calls[0][0]).toMatchObject({ requireApprovalForExternalGithub: true });
    expect(sessionManager.sendMessage.mock.calls[0][1]).toContain(GUARDRAIL);
    const follow = await svc.createJob({
      name: 'follow',
      trigger,
      action: { kind: 'follow_up', sessionId: 'abc', prompt: 'go', requireApprovalForExternalGithub: true },
    });
    await svc.runNow(follow.id);
    await svc.waitForIdle();
    expect(sessionManager.gateExternalGithub).toHaveBeenCalledWith('abc');
    expect(sessionManager.queueOrSend.mock.calls[0][1]).toContain(GUARDRAIL);
  });

  it('validates the flag', () => {
    const flag = 'requireApprovalForExternalGithub';
    expect(validateAction({ kind: 'new_session', cwd: '/a', agent: 'claude', prompt: 'p', [flag]: 'yes' }).ok).toBe(false);
    expect(validateAction({ kind: 'follow_up', sessionId: 's', prompt: 'p', [flag]: 1 }).ok).toBe(false);
    expect(validateAction({ kind: 'orch', cwd: '/a', [flag]: true })).toEqual({
      ok: false,
      error: `action.${flag} is not supported for orch schedules`,
    });
    expect(validateAction({ kind: 'shell', cwd: '/a', command: 'ls', [flag]: true }).ok).toBe(false);
  });

  it('answers the approval route with 400, 404 and 409', async () => {
    const svc = service();
    const job = await svc.createJob(workerRequest());
    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: 't', projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as any, { worktreesRoot: tmpDir }),
      schedulerService: svc,
    });
    const post = (id: string, payload: object) =>
      app.inject({ method: 'POST', url: `/api/schedules/${id}/external-approval`, headers: { authorization: 'Bearer t' }, payload });
    expect((await post(job.id, { key: 'a/b#1', decision: 'maybe' })).statusCode).toBe(400);
    expect((await post('nope', { key: 'a/b#1', decision: 'approve' })).statusCode).toBe(404);
    expect((await post(job.id, { key: 'a/b#1', decision: 'approve' })).statusCode).toBe(409);
    await app.close();
  });

  it('keeps the chat gate across restarts and handoffs without changing permissions', async () => {
    const proc: AgentProcess = { sendUserMessage() {}, cancel() {}, kill() {}, onEvent(_cb: (ev: StreamEventPayload) => void) {}, onExit() {} };
    const adapter = { agent: 'claude', buildArgs: () => [], spawn: () => proc } as AgentAdapter;
    const gateStore = new ExternalGateStore(path.join(tmpDir, 'gate.json'));
    const manager = () =>
      new SessionManager({ claude: adapter } as any, { worktreesRoot: tmpDir, externalGateStore: gateStore });

    const first = manager();
    const a = await first.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'c1' });
    expect(first.isExternalGithubGated(a.sessionId)).toBe(false);
    first.gateExternalGithub(a.sessionId);
    const next = await first.createSession({ agent: 'claude', cwd: tmpDir, handoffFromSessionId: a.sessionId });
    expect(first.isExternalGithubGated(next.sessionId)).toBe(true);
    expect(first.getHandoffInfo(a.sessionId)).toMatchObject({ requireApprovalForExternalGithub: true });
    expect(first.getHandoffInfo(a.sessionId)).not.toHaveProperty('requireApprovals');

    const second = manager();
    const resumed = await second.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'c1' });
    expect(second.isExternalGithubGated(resumed.sessionId)).toBe(true);
  });
});
