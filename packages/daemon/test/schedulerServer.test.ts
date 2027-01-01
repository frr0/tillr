import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ScheduleJob, ScheduleStreamEvent, StreamEventPayload } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { SchedulerService } from '../src/scheduler/index.js';
import { validateProjectCwd } from '../src/projects.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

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

describe('scheduler HTTP & WS routes', () => {
  const token = 'sched-secret-token';
  let tmpDir: string;
  let projDir: string;
  let app: FastifyInstance;
  let scheduler: SchedulerService;
  let shellRunner: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-sched-srv-')));
    projDir = path.join(tmpDir, 'projA');
    await fs.mkdir(projDir);
    const worktreesRoot = path.join(tmpDir, 'worktrees');
    const adapter = new DummyAdapter();
    const sessionManager = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { worktreesRoot },
    );
    shellRunner = vi.fn(async () => ({ exitCode: 0, output: 'hello from shell' }));
    scheduler = new SchedulerService({
      storePath: path.join(tmpDir, 'schedules.json'),
      sessionManager,
      shellRunner,
      validateCwd: (cwd) => validateProjectCwd(cwd, tmpDir, undefined, worktreesRoot),
    });
    scheduler.start();

    app = buildServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        authToken: token,
        projectsRoot: tmpDir,
      },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager,
      worktreesRoot,
      schedulerService: scheduler,
    });
  });

  afterEach(async () => {
    scheduler.stop();
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const authHeaders = { authorization: `Bearer ${token}` };

  it('requires authentication on schedule routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/schedules' });
    expect(res.statusCode).toBe(401);
  });

  it('supports full CRUD, pause/resume, manual run, and runs listing', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: authHeaders,
      payload: {
        name: 'Check build',
        trigger: { kind: 'interval', everyMs: 120_000 },
        action: { kind: 'shell', cwd: projDir, command: 'npm test' },
        missedPolicy: 'run_now',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as ScheduleJob;
    expect(created.status).toBe('scheduled');
    expect(created.missedPolicy).toBe('run_now');

    const listRes = await app.inject({ method: 'GET', url: '/api/schedules', headers: authHeaders });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().jobs).toHaveLength(1);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/schedules/${created.id}`,
      headers: authHeaders,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().id).toBe(created.id);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/schedules/${created.id}`,
      headers: authHeaders,
      payload: { name: 'Check build v2' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().name).toBe('Check build v2');

    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/pause`,
      headers: authHeaders,
    });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().status).toBe('paused');

    const resumeRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/resume`,
      headers: authHeaders,
    });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().status).toBe('scheduled');

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/run`,
      headers: authHeaders,
    });
    expect(runRes.statusCode).toBe(202);
    await scheduler.waitForIdle();

    const runsRes = await app.inject({
      method: 'GET',
      url: `/api/schedules/${created.id}/runs`,
      headers: authHeaders,
    });
    expect(runsRes.statusCode).toBe(200);
    expect(runsRes.json().runs).toHaveLength(1);
    expect(runsRes.json().runs[0]).toMatchObject({
      status: 'completed',
      exitCode: 0,
      output: 'hello from shell',
    });

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/schedules/${created.id}`,
      headers: authHeaders,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, id: created.id });

    const missingRes = await app.inject({
      method: 'GET',
      url: `/api/schedules/${created.id}`,
      headers: authHeaders,
    });
    expect(missingRes.statusCode).toBe(404);
  });

  it('rejects invalid requests with 400, busy operations with 409, and unknown ids with 404', async () => {
    const outsideDir = path.dirname(tmpDir);
    const badCases = [
      { name: '', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
      { name: 'Too fast', trigger: { kind: 'interval', everyMs: 1_000 }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
      { name: 'Bad cron', trigger: { kind: 'cron', expression: 'invalid' }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
      { name: 'Bad at', trigger: { kind: 'at', runAt: 'not-a-date' }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
      { name: 'Past at', trigger: { kind: 'at', runAt: '2020-01-01T00:00:00Z' }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
      { name: 'Bad timeout', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'shell', cwd: projDir, command: 'ls', timeoutMs: 100 } },
      { name: 'Outside cwd', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'shell', cwd: outsideDir, command: 'ls' } },
      { name: 'Dash model', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'new_session', cwd: projDir, agent: 'claude', prompt: 'hi', model: '--danger' } },
      { name: 'Space model', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'new_session', cwd: projDir, agent: 'claude', prompt: 'hi', model: 'bad model' } },
      { name: 'Billing non-native', trigger: { kind: 'interval', everyMs: 60_000 }, action: { kind: 'new_session', cwd: projDir, agent: 'claude', prompt: 'hi', billingMode: 'api_key' } },
      { name: 'Unknown bucket', trigger: { kind: 'quota_ready', bucket: 'invalid:bucket' }, action: { kind: 'shell', cwd: projDir, command: 'ls' } },
    ];
    for (const payload of badCases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/schedules',
        headers: authHeaders,
        payload,
      });
      expect(res.statusCode, payload.name).toBe(400);
    }

    const notFound = await app.inject({
      method: 'POST',
      url: '/api/schedules/does-not-exist/pause',
      headers: authHeaders,
    });
    expect(notFound.statusCode).toBe(404);

    // Concurrent runNow returns 409
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    shellRunner.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          markStarted();
          release = () => resolve({ exitCode: 0, output: 'done' });
        }),
    );
    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: authHeaders,
      payload: {
        name: 'Slow job',
        trigger: { kind: 'interval', everyMs: 60_000 },
        action: { kind: 'shell', cwd: projDir, command: 'sleep 1' },
      },
    });
    const created = createdRes.json() as ScheduleJob;
    const run1 = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/run`,
      headers: authHeaders,
    });
    expect(run1.statusCode).toBe(202);
    const run2 = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/run`,
      headers: authHeaders,
    });
    expect(run2.statusCode).toBe(409);
    const busyResume = await app.inject({
      method: 'POST',
      url: `/api/schedules/${created.id}/resume`,
      headers: authHeaders,
    });
    expect(busyResume.statusCode).toBe(409);
    await started;
    release();
    await scheduler.waitForIdle();
  });

  it('rejects /api/schedules/stream without valid single-use schedules ticket', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const baseWs = address.replace('http://', 'ws://');

    const expectUpgradeRejected = async (url: string) => {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(url);
        ws.on('open', () => {
          ws.close();
          reject(new Error(`Expected WS upgrade rejection for ${url}`));
        });
        ws.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        ws.on('error', () => {
          resolve();
        });
      });
    };

    // Missing ticket
    await expectUpgradeRejected(`${baseWs}/api/schedules/stream`);

    // Wrong-purpose ticket
    const wrongTicketRes = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: authHeaders,
      payload: { purpose: 'notifications' },
    });
    const wrongTicket = (wrongTicketRes.json() as { ticket: string }).ticket;
    await expectUpgradeRejected(
      `${baseWs}/api/schedules/stream?ticket=${encodeURIComponent(wrongTicket)}`,
    );

    // Valid ticket works once, then replay is rejected
    const ticketRes = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: authHeaders,
      payload: { purpose: 'schedules' },
    });
    const { ticket } = ticketRes.json() as { ticket: string };
    const ws = new WebSocket(`${baseWs}/api/schedules/stream?ticket=${encodeURIComponent(ticket)}`);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.close();

    await expectUpgradeRejected(
      `${baseWs}/api/schedules/stream?ticket=${encodeURIComponent(ticket)}`,
    );
  });

  it('streams schedule events over authenticated WS with ticket', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ticketRes = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: authHeaders,
      payload: { purpose: 'schedules' },
    });
    expect(ticketRes.statusCode).toBe(201);
    const { ticket } = ticketRes.json() as { ticket: string };

    const wsUrl = `${address.replace('http://', 'ws://')}/api/schedules/stream?ticket=${encodeURIComponent(ticket)}`;
    const events: ScheduleStreamEvent[] = [];
    const waiters: Array<{
      predicate: (ev: ScheduleStreamEvent) => boolean;
      resolve: (ev: ScheduleStreamEvent) => void;
      timeout: NodeJS.Timeout;
    }> = [];
    const ws = new WebSocket(wsUrl);

    ws.on('message', (raw: WebSocket.RawData) => {
      const ev = JSON.parse(raw.toString('utf8')) as ScheduleStreamEvent;
      events.push(ev);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(ev)) {
          const [w] = waiters.splice(i, 1);
          clearTimeout(w.timeout);
          w.resolve(ev);
        }
      }
    });

    const waitForEvent = (predicate: (ev: ScheduleStreamEvent) => boolean) => {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<ScheduleStreamEvent>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for WS event')), 3_000);
        waiters.push({ predicate, resolve, timeout });
      });
    };

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });

    const snapshot = await waitForEvent((ev) => ev.type === 'snapshot');
    expect(snapshot).toEqual({ type: 'snapshot', jobs: [] });

    const createdEventPromise = waitForEvent((ev) => ev.type === 'job_updated');

    await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: authHeaders,
      payload: {
        name: 'Streamed job',
        trigger: { kind: 'interval', everyMs: 60_000 },
        action: { kind: 'shell', cwd: projDir, command: 'echo stream' },
      },
    });

    const createdEv = await createdEventPromise;
    expect(createdEv.type).toBe('job_updated');
    ws.close();
  });

  it('serves held-issues listing and release routes with proper status codes', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/schedules/x/held-issues' });
    expect(unauth.statusCode).toBe(401);

    const missingList = await app.inject({
      method: 'GET',
      url: '/api/schedules/nonexistent/held-issues',
      headers: authHeaders,
    });
    expect(missingList.statusCode).toBe(404);

    const missingRelease = await app.inject({
      method: 'POST',
      url: '/api/schedules/nonexistent/held-issues/10/release',
      headers: authHeaders,
      payload: {},
    });
    expect(missingRelease.statusCode).toBe(404);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: authHeaders,
      payload: {
        name: 'Shell job',
        trigger: { kind: 'interval', everyMs: 120_000 },
        action: { kind: 'shell', cwd: projDir, command: 'echo ok' },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const job = createRes.json() as ScheduleJob;

    const emptyList = await app.inject({
      method: 'GET',
      url: `/api/schedules/${job.id}/held-issues`,
      headers: authHeaders,
    });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ heldIssues: [] });

    for (const bad of ['0', '-1', 'abc', '1.5', '12x']) {
      const badRes = await app.inject({
        method: 'POST',
        url: `/api/schedules/${job.id}/held-issues/${bad}/release`,
        headers: authHeaders,
      });
      expect(badRes.statusCode).toBe(400);
    }

    const badBody = await app.inject({
      method: 'POST',
      url: `/api/schedules/${job.id}/held-issues/10/release`,
      headers: authHeaders,
      payload: { confirmUnpublished: 'yes' },
    });
    expect(badBody.statusCode).toBe(400);

    const notHeld = await app.inject({
      method: 'POST',
      url: `/api/schedules/${job.id}/held-issues/10/release`,
      headers: authHeaders,
      payload: {},
    });
    expect(notHeld.statusCode).toBe(200);
    expect(notHeld.json()).toEqual({ released: false, issueNumber: 10, heldIssues: [] });

    // Stub getHeldIssues / releaseHeldIssue outcomes for HTTP status & error code mapping.
    const spyHeld = vi.spyOn(scheduler, 'getHeldIssues').mockResolvedValueOnce({
      heldIssues: [
        {
          issueNumber: 10,
          runId: 'r1',
          jobId: job.id,
          jobName: job.name,
          runStatus: 'completed',
          startedAt: 1_000,
          finishedAt: 2_000,
          reason: 'completed_worktree',
          hasUnpublishedWork: true,
          releasable: true,
          worktreePath: '/tmp/wt-10',
        },
      ],
    });
    const listHeld = await app.inject({
      method: 'GET',
      url: `/api/schedules/${job.id}/held-issues`,
      headers: authHeaders,
    });
    expect(listHeld.statusCode).toBe(200);
    expect(listHeld.json().heldIssues).toHaveLength(1);
    spyHeld.mockRestore();

    const { ScheduleBusyError } = await import('../src/scheduler/scheduler.js');
    const spyRelease = vi
      .spyOn(scheduler, 'releaseHeldIssue')
      .mockRejectedValueOnce(
        new ScheduleBusyError(job.id, 'Cannot release an issue with a run in progress', {
          code: 'in_progress',
        }),
      )
      .mockRejectedValueOnce(
        new ScheduleBusyError(
          job.id,
          'Worktree has uncommitted or unpushed work; confirmation required to release',
          { code: 'unpublished_work_confirmation_required' },
        ),
      )
      .mockResolvedValueOnce({ released: true, issueNumber: 10, heldIssues: [] });

    const inProg = await app.inject({
      method: 'POST',
      url: `/api/schedules/${job.id}/held-issues/10/release`,
      headers: authHeaders,
      payload: {},
    });
    expect(inProg.statusCode).toBe(409);
    expect(inProg.json()).toMatchObject({ code: 'in_progress' });

    const needsConfirm = await app.inject({
      method: 'POST',
      url: `/api/schedules/${job.id}/held-issues/10/release`,
      headers: authHeaders,
      payload: {},
    });
    expect(needsConfirm.statusCode).toBe(409);
    expect(needsConfirm.json()).toMatchObject({ code: 'unpublished_work_confirmation_required' });

    const okRelease = await app.inject({
      method: 'POST',
      url: `/api/schedules/${job.id}/held-issues/10/release`,
      headers: authHeaders,
      payload: { confirmUnpublished: true },
    });
    expect(okRelease.statusCode).toBe(200);
    expect(okRelease.json()).toEqual({ released: true, issueNumber: 10, heldIssues: [] });
    spyRelease.mockRestore();
  });

  it('lists the GitHub repos of a validated folder', async () => {
    const lookup = (cwd: string, headers: Record<string, string> = authHeaders) =>
      app.inject({ method: 'GET', url: `/api/schedules/github-repos?cwd=${encodeURIComponent(cwd)}`, headers });

    expect((await lookup(projDir, {})).statusCode).toBe(401);

    // Not a git checkout: nothing to report, and the :id route must not answer instead.
    const plain = await lookup(projDir);
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).toEqual({ repos: [], cwd: projDir });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: projDir });
    git('init', '-q');
    git('remote', 'add', 'origin', 'git@github.com:me/fork.git');
    git('remote', 'add', 'upstream', 'https://github.com/them/project.git');
    git('remote', 'add', 'mirror', 'https://example.com/me/other.git');
    expect((await lookup(projDir)).json().repos).toEqual(['me/fork', 'them/project']);

    const missing = await app.inject({ method: 'GET', url: '/api/schedules/github-repos', headers: authHeaders });
    expect(missing.statusCode).toBe(400);
    expect((await lookup(path.join(tmpDir, 'nope'))).statusCode).toBe(400);
  });
});
