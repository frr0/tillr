import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AgentType, HarnessEvent, ImageAttachment, SideAgentInfo, SequencedEvent, StreamEventPayload } from '@tillr/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { CheckpointStore } from '../src/checkpoints.js';
import { SessionBusyError, SessionManager } from '../src/sessions/sessionManager.js';
import { DelegationManager } from '../src/delegation/delegationManager.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import { SideAgentManager } from '../src/delegation/sideAgentManager.js';
import { buildSideTranscript, resolvedSideContext, restoreSideReports, stripSideReports, withSideReports } from '../src/delegation/sideContext.js';
import { HarnessEventLog } from '../src/harnessLog.js';
import { PendingRequestRegistry } from '../src/tillrMcp/requestRegistry.js';
import { SystemMonitor } from '../src/systemMonitor.js';
import { buildServer } from '../src/server.js';
import { Supervisor, type CheckRunner } from '../src/supervisor.js';
import { VerifyStore } from '../src/verifyStore.js';
import { HandoffManager } from '../src/handoff.js';

class FakeProcess implements AgentProcess {
  events: Array<(ev: StreamEventPayload) => void> = [];
  exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  sent: Array<{ text: string; images?: ImageAttachment[] }> = [];
  killed = false;
  cancelled = false;
  constructor(readonly options: SpawnOptions, private readonly fail: () => Error | undefined) {}
  sendUserMessage(text: string, images?: ImageAttachment[]): void {
    const error = this.fail();
    if (error) throw error;
    this.sent.push({ text, images });
  }
  cancel(): void { this.cancelled = true; }
  kill(): void { this.killed = true; }
  onEvent(cb: (ev: StreamEventPayload) => void): void { this.events.push(cb); }
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void { this.exits.push(cb); }
  emit(...events: StreamEventPayload[]): void { for (const event of events) for (const cb of this.events) cb(event); }
}

class FakeAdapter implements AgentAdapter {
  processes: FakeProcess[] = [];
  /** Return an error to make the next spawn or send fail. */
  spawnError: () => Error | undefined = () => undefined;
  sendError: () => Error | undefined = () => undefined;
  constructor(readonly agent: AgentType) {}
  buildArgs(): string[] { return []; }
  spawn(options: SpawnOptions): AgentProcess {
    const error = this.spawnError();
    if (error) throw error;
    const proc = new FakeProcess(options, () => this.sendError());
    this.processes.push(proc);
    return proc;
  }
}

const waitFor = async (check: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))); });

async function setup(options: {
  repo?: boolean; agent?: AgentType; maxRunningProcesses?: number; permissionMode?: 'plan' | 'bypassPermissions';
  requireApprovals?: boolean; isAgyBusy?: () => boolean; checkpoints?: CheckpointStore; sideReportDebounceMs?: number; turnCheckpoints?: boolean;
} = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-side-')));
  dirs.push(dir);
  const root = path.join(dir, 'repo');
  await fs.mkdir(root);
  if (options.repo !== false) {
    git(root, 'init', '-q');
    await fs.writeFile(path.join(root, 'tracked.txt'), 'one\n');
    await fs.writeFile(path.join(root, '.gitignore'), 'ignored.txt\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'init');
  }
  const agent = options.agent ?? 'claude';
  const adapter = new FakeAdapter(agent);
  const adapters = { [agent]: adapter } as unknown as Record<AgentType, AgentAdapter>;
  const log = new HarnessEventLog(path.join(dir, 'events'));
  const sessions = new SessionManager(adapters, {
    projectsRoot: dir, worktreesRoot: path.join(dir, 'worktrees'), harnessLog: log,
    maxRunningProcesses: options.maxRunningProcesses, sideReportDebounceMs: options.sideReportDebounceMs,
    ...(options.turnCheckpoints ? { checkpoints: new CheckpointStore() } : {}),
  });
  const side = new SideAgentManager({
    adapters, sessions, worktreesRoot: path.join(dir, 'worktrees'), progressThrottleMs: 0, isAgyBusy: options.isAgyBusy,
    checkpoints: options.checkpoints,
  });
  const { sessionId } = await sessions.createSession({
    agent, cwd: root, permissionMode: options.permissionMode, requireApprovals: options.requireApprovals,
  });
  const events: SequencedEvent[] = [];
  sessions.subscribe(sessionId, 0, (event) => events.push(event));
  const types = () => events.map((e) => e.event.type);
  const of = <T extends StreamEventPayload['type']>(type: T) =>
    events.map((e) => e.event).filter((e): e is Extract<StreamEventPayload, { type: T }> => e.type === type);
  const startMain = () => {
    sessions.sendMessage(sessionId, 'main task');
    return adapter.processes[0];
  };
  return { dir, root, adapter, adapters, sessions, side, sessionId, events, types, of, startMain, log };
}

const image: ImageAttachment = { name: 'a.png', mimeType: 'image/png', dataBase64: 'aGk=' };
const done: StreamEventPayload = { type: 'turn_complete' };

describe('SideAgentManager', () => {
  it('runs next to the main turn without touching it', async () => {
    const t = await setup();
    const main = t.startMain();
    main.emit({ type: 'text_delta', text: 'main is thinking' });
    const result = await t.side.start(t.sessionId, 'also check the login', [image]);
    expect(result.outcome).toBe('started');
    const child = t.adapter.processes[1];
    expect(child.sent[0].images).toEqual([image]);
    expect(child.sent[0].text).toContain('User: main task');
    expect(child.sent[0].text).toContain('main is thinking');
    expect(child.sent[0].text).toContain('also check the login');
    expect(child.options.forkSession).toBeUndefined();
    expect(child.options.conversationId).toBeUndefined();
    child.emit({ type: 'text_delta', text: 'looked at auth' }, done);
    await waitFor(() => t.of('side_finished').length === 1);
    expect(t.of('side_finished')[0].side).toMatchObject({ status: 'done', output: 'looked at auth', text: 'also check the login' });
    expect(t.of('side_progress').at(-1)?.output).toBe('looked at auth');
    expect(t.of('text_delta').map((e) => e.text)).toEqual(['main is thinking']);
    expect(t.types()).not.toContain('turn_complete');
    expect(t.sessions.getSideParent(t.sessionId)?.running).toBe(true);
    expect(main.killed || main.cancelled).toBe(false);
    expect(child.killed).toBe(true);
  });

  it('runs at most three per session, then queues', async () => {
    const t = await setup();
    t.startMain();
    for (let i = 0; i < 3; i++) expect((await t.side.start(t.sessionId, `m${i}`)).outcome).toBe('started');
    const fourth = await t.side.start(t.sessionId, 'fourth');
    expect(fourth).toMatchObject({ outcome: 'queued', reason: expect.stringContaining('3') });
    expect(fourth.queue.map((q) => q.text)).toEqual(['fourth']);
  });

  it('queues the message once, with images, when the agent cannot start', async () => {
    const t = await setup();
    t.startMain();
    t.adapter.spawnError = () => new Error('no binary');
    const result = await t.side.start(t.sessionId, 'urgent', [image]);
    expect(result).toMatchObject({ outcome: 'queued', reason: 'no binary' });
    expect(result.queue).toHaveLength(1);
    expect(result.queue[0]).toMatchObject({ text: 'urgent', images: [image] });
    expect(t.types()).not.toContain('side_started');
    expect(await fs.readdir(path.join(t.dir, 'worktrees'))).toEqual([]);
  });

  it('queues when the process cap is reached without evicting the parent', async () => {
    const t = await setup({ maxRunningProcesses: 1 });
    const main = t.startMain();
    expect((await t.side.start(t.sessionId, 'x')).outcome).toBe('queued');
    expect(main.killed).toBe(false);
  });

  it('runs the message exactly once when the parent goes idle while starting', async () => {
    const t = await setup();
    const main = t.startMain();
    const pending = t.side.start(t.sessionId, 'late');
    t.adapter.spawnError = () => new Error('boom');
    main.emit(done);
    const result = await pending;
    expect(result.outcome).toBe('sent');
    expect(result.queue).toEqual([]);
    expect(main.sent.filter((m) => m.text === 'late')).toHaveLength(1);
    expect(t.of('user_message').filter((e) => e.text === 'late')).toHaveLength(1);
  });

  it('sends normally when the session is idle', async () => {
    const t = await setup();
    expect(await t.side.start(t.sessionId, 'hello')).toEqual({ outcome: 'sent', queue: [] });
    expect(t.adapter.processes[0].sent.map((m) => m.text)).toEqual(['hello']);
  });

  it('cancels only the chosen agent, and stopping the main turn stops none', async () => {
    const t = await setup();
    t.startMain();
    const first = await t.side.start(t.sessionId, 'one');
    await t.side.start(t.sessionId, 'two');
    const [main, a, b] = t.adapter.processes;
    expect(await t.side.cancel(t.sessionId, first.side!.id)).toBe(true);
    expect([a.killed, b.killed, main.killed]).toEqual([true, false, false]);
    expect(t.of('side_finished')[0].side.status).toBe('cancelled');
    t.sessions.cancelTurn(t.sessionId);
    t.sessions.interruptAndSendNow(t.sessionId, 'stop and send');
    expect(b.killed).toBe(false);
  });

  it('works on a copy of the uncommitted state and leaves the parent tree alone', async () => {
    const t = await setup();
    await fs.writeFile(path.join(t.root, 'tracked.txt'), 'two\n');
    await fs.writeFile(path.join(t.root, 'new.txt'), 'new\n');
    await fs.writeFile(path.join(t.root, 'ignored.txt'), 'secret\n');
    const before = git(t.root, 'status', '--porcelain');
    t.startMain();
    const { side } = await t.side.start(t.sessionId, 'edit');
    const worktree = side!.worktreePath!;
    expect(side!.isolated).toBe(true);
    expect(await fs.readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('two\n');
    expect(await fs.readFile(path.join(worktree, 'new.txt'), 'utf8')).toBe('new\n');
    await expect(fs.access(path.join(worktree, 'ignored.txt'))).rejects.toThrow();
    expect(git(t.root, 'status', '--porcelain')).toBe(before);

    await fs.writeFile(path.join(worktree, 'side.txt'), 'side\n');
    t.adapter.processes[1].emit(done);
    await waitFor(() => t.of('side_finished').length === 1);
    expect(t.of('side_finished')[0].side).toMatchObject({ filesChanged: 1, branch: side!.branch, worktreePath: worktree });
    const diff = await t.side.diff(t.sessionId, side!.id);
    expect(diff).toContain('side.txt');
    expect(diff).not.toContain('new.txt');
    expect(await t.side.discard(t.sessionId, side!.id)).toBe(true);
    await expect(fs.access(worktree)).rejects.toThrow();
  });

  it('removes the worktree and branch when nothing changed', async () => {
    const t = await setup();
    await fs.writeFile(path.join(t.root, 'tracked.txt'), 'dirty\n');
    t.startMain();
    const { side } = await t.side.start(t.sessionId, 'look');
    t.adapter.processes[1].emit(done);
    await waitFor(() => t.of('side_finished').length === 1);
    expect(t.of('side_finished')[0].side).toMatchObject({ filesChanged: 0 });
    expect(t.of('side_finished')[0].side.worktreePath).toBeUndefined();
    await expect(fs.access(side!.worktreePath!)).rejects.toThrow();
    expect(git(t.root, 'branch', '--list', side!.branch!)).toBe('');
  });

  it('shares the directory outside a git repository', async () => {
    const t = await setup({ repo: false });
    t.startMain();
    const { side } = await t.side.start(t.sessionId, 'look');
    expect(side).toMatchObject({ isolated: false });
    expect(t.adapter.processes[1].options.cwd).toBe(t.root);
    expect(t.adapter.processes[1].sent[0].text).toContain('avoid editing files');
  });

  it('reports to the main agent once, keeping the visible text', async () => {
    const t = await setup();
    const main = t.startMain();
    await t.side.start(t.sessionId, 'check login');
    t.adapter.processes[1].emit({ type: 'text_delta', text: 'login is fine' }, done);
    await waitFor(() => t.of('side_finished').length === 1);
    expect(main.sent).toHaveLength(1);
    main.emit(done);

    t.adapter.sendError = () => new Error('pipe closed');
    expect(() => t.sessions.sendMessage(t.sessionId, 'lost')).toThrow('pipe closed');
    t.adapter.sendError = () => undefined;
    main.emit(done);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(main.sent[1].text).toContain('login is fine');
    expect(main.sent[1].text.endsWith('\n\nnext')).toBe(true);
    expect(stripSideReports(main.sent[1].text)).toBe('next');
    expect(t.of('user_message').at(-1)?.text).toBe('next');
    main.emit(done);
    t.sessions.sendMessage(t.sessionId, 'again');
    expect(main.sent[2].text).toBe('again');
  });

  it('inherits the permissions of the parent', async () => {
    const t = await setup({ permissionMode: 'bypassPermissions', requireApprovals: true });
    t.startMain();
    await t.side.start(t.sessionId, 'x');
    const [main, child] = t.adapter.processes;
    expect(child.options.permissionMode).toBe(main.options.permissionMode);
    expect(child.options.permissionPolicy).toEqual(main.options.permissionPolicy);
    expect(child.options.permissionPolicy?.preset).not.toBe('bypass');
  });

  it('queues an agy message while agy cannot run another process', async () => {
    const t = await setup({ agent: 'agy', isAgyBusy: () => true });
    t.startMain();
    expect(await t.side.start(t.sessionId, 'x')).toMatchObject({ outcome: 'queued', reason: expect.stringContaining('agy') });
  });

  it('refuses an agy delegation while an agy side agent is starting or running', async () => {
    const t = await setup({ agent: 'agy' });
    const delegation = new DelegationManager({
      adapters: t.adapters,
      quota: { getQuota: async () => ({}) as never },
      getParentCwd: () => t.root,
      reserveProcess: () => () => undefined,
      emit: () => undefined,
      updateSubagent: () => undefined,
      isAgySideBusy: () => t.side.agyBusy,
    });
    t.startMain();
    const pending = t.side.start(t.sessionId, 'x');
    const attempt = () => delegation.delegate(t.sessionId, 'agy', 'task', new AbortController().signal);
    await expect(attempt()).rejects.toThrow('parallel agy agent');
    await pending;
    await expect(attempt()).rejects.toThrow('parallel agy agent');
  });

  it('removes the branch from a pending report when the worktree is discarded', async () => {
    const t = await setup();
    const main = t.startMain();
    const { side } = await t.side.start(t.sessionId, 'edit');
    await fs.writeFile(path.join(side!.worktreePath!, 'f.txt'), 'x\n');
    t.adapter.processes[1].emit(done);
    await waitFor(() => t.of('side_finished').length === 1);
    await t.side.discard(t.sessionId, side!.id);
    main.emit(done);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(main.sent[1].text).toContain('Message: edit');
    expect(main.sent[1].text).not.toContain(side!.branch!);
  });

  it('cancels side agents and drops their reports on rewind', async () => {
    const t = await setup();
    t.startMain().emit(done);
    t.sessions.sendMessage(t.sessionId, 'second');
    await t.side.start(t.sessionId, 'x');
    await t.side.cancelForRewind(t.sessionId);
    expect(t.adapter.processes[1].killed).toBe(true);
    expect(t.of('side_finished')[0].side.status).toBe('cancelled');
    t.adapter.processes[0].emit(done);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(t.adapter.processes[0].sent.at(-1)?.text).toBe('next');
  });

  it('waits for a starting side agent before a rewind and does not requeue it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    class GatedCheckpoints extends CheckpointStore {
      override async createSnapshotWorktree(cwd: string, worktreePath: string, branch: string) {
        entered = true;
        await gate;
        return super.createSnapshotWorktree(cwd, worktreePath, branch);
      }
    }
    const t = await setup({ checkpoints: new GatedCheckpoints() });
    t.startMain();
    const started = t.side.start(t.sessionId, 'x').catch((error: Error) => error);
    await waitFor(() => entered);
    let cancelled = false;
    const rewind = t.side.cancelForRewind(t.sessionId).then(() => { cancelled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cancelled).toBe(false);
    release();
    await rewind;
    expect(await fs.readdir(path.join(t.dir, 'worktrees'))).toEqual([]);
    expect(await started).toBeInstanceOf(SessionBusyError);
    expect(t.sessions.getQueue(t.sessionId)).toEqual([]);
    expect(t.adapter.processes).toHaveLength(1);
  });

  it('keeps the session while a side agent runs, and stops it on shutdown', async () => {
    const t = await setup();
    const main = t.startMain();
    await t.side.start(t.sessionId, 'x');
    main.emit(done);
    for (const exit of main.exits) exit(0, null);
    expect(t.sessions.pruneIdleSessions(Date.now() + 10 ** 9)).toBe(0);
    t.sessions.shutdownAll();
    expect(t.adapter.processes[1].killed).toBe(true);
  });

  it('reports a side agent cut off by a restart as failed', async () => {
    const t = await setup();
    const main = t.startMain();
    main.emit({ type: 'session_started', sessionId: t.sessionId, conversationId: 'conv-1' });
    const { side } = await t.side.start(t.sessionId, 'x');
    t.sessions.shutdownAll();
    await t.log.flush();

    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: 'tok', projectsRoot: t.dir },
      configPath: path.join(t.dir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      systemMonitor: new SystemMonitor({ statePath: path.join(t.dir, 'energy.json') }),
      harnessLog: t.log,
    });
    const history = await app.inject({ url: '/api/conversations/claude/conv-1/events', headers: { authorization: 'Bearer tok' } });
    expect(history.json().events.at(-1).event).toMatchObject({ type: 'side_finished', side: { id: side!.id, status: 'failed' } });
    const seqs = history.json().events.map((e: { seq: number }) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    const next = await t.log.append('claude', 'conv-1', 'later', { type: 'error', message: 'later' });
    expect(next).toBe(seqs.at(-1) + 1);
    await app.close();

    const restarted = new SessionManager(t.adapters, { projectsRoot: t.dir, harnessLog: t.log });
    const session = await restarted.createSession({ agent: 'claude', cwd: t.root, conversationId: 'conv-1' });
    expect(session.sideAgents).toMatchObject([{ id: side!.id, status: 'failed', error: expect.stringContaining('restart') }]);
    await t.log.flush();
    expect((await t.log.read('claude', 'conv-1')).filter((e) => e.event.type === 'side_finished')).toHaveLength(1);
    restarted.shutdownAll();
  });

  it('serves the REST routes', async () => {
    const t = await setup();
    t.startMain();
    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: 'tok', projectsRoot: t.dir },
      configPath: path.join(t.dir, 'config.json'),
      sessionManager: t.sessions,
      sideAgentManager: t.side,
      systemMonitor: new SystemMonitor({ statePath: path.join(t.dir, 'energy.json') }),
    });
    const headers = { authorization: 'Bearer tok' };
    const base = `/api/sessions/${t.sessionId}/side`;
    expect((await app.inject({ method: 'POST', url: base, headers, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/nope/side', headers, payload: { text: 'x' } })).statusCode).toBe(404);
    const started = await app.inject({ method: 'POST', url: base, headers, payload: { text: 'x' } });
    expect(started.statusCode).toBe(202);
    const id = started.json().side.id as string;
    expect((await app.inject({ url: `${base}/${id}/diff`, headers })).json()).toEqual({ diff: '' });
    await fs.writeFile(path.join(started.json().side.worktreePath, 'f.txt'), 'x\n');
    expect((await app.inject({ method: 'POST', url: `${base}/${id}/cancel`, headers })).json()).toEqual({ cancelled: true });
    expect((await app.inject({ method: 'DELETE', url: `${base}/${id}/worktree`, headers })).json()).toEqual({ discarded: true });
    expect((await app.inject({ url: `${base}/${id}/diff`, headers })).statusCode).toBe(404);
    await app.close();
  });
});

describe('side agent closure', () => {
  const app = (
    t: Awaited<ReturnType<typeof setup>>,
    harnessLog: Pick<HarnessEventLog, 'read' | 'append'> = t.log,
    sideAgentManager?: Pick<SideAgentManager, 'start' | 'cancel' | 'diff' | 'discard' | 'knows'>,
  ) => buildServer({
    config: { host: '127.0.0.1', port: 0, authToken: 'tok', projectsRoot: t.dir },
    configPath: path.join(t.dir, 'config.json'),
    sessionManager: new SessionManager({} as never),
    ...(sideAgentManager ? { sideAgentManager } : {}),
    systemMonitor: new SystemMonitor({ statePath: path.join(t.dir, 'energy.json') }),
    harnessLog,
  });
  const get = async (server: ReturnType<typeof buildServer>) => {
    const res = await server.inject({ url: '/api/conversations/claude/conv-1/events', headers: { authorization: 'Bearer tok' } });
    return (res.json().events as Array<{ event: StreamEventPayload }>).filter((e) => e.event.type === 'side_finished');
  };
  const logged = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await t.log.read('claude', 'conv-1')).filter((e) => e.event.type === 'side_finished');
  const running = async () => {
    const t = await setup();
    t.startMain().emit({ type: 'session_started', sessionId: t.sessionId, conversationId: 'conv-1' });
    const { side } = await t.side.start(t.sessionId, 'x');
    await t.log.flush();
    return { t, id: side!.id };
  };
  /** Drops the session the way pruning does. */
  const removeSession = (t: Awaited<ReturnType<typeof setup>>) => {
    const internals = t.sessions as unknown as { sessions: Map<string, unknown>; notifySessionRemoved(id: string): void };
    internals.sessions.delete(t.sessionId);
    internals.notifySessionRemoved(t.sessionId);
  };

  it('closes an orphan once for concurrent history requests', async () => {
    const { t } = await running();
    t.sessions.shutdownAll();
    const server = app(t);
    const results = await Promise.all([get(server), get(server), get(server)]);
    expect(results.map((r) => r.length)).toEqual([1, 1, 1]);
    expect(await logged(t)).toHaveLength(1);
    await server.close();
  });

  it('does not append again for a request that read the log before the close', async () => {
    const { t } = await running();
    t.sessions.shutdownAll();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const server = app(t, {
      append: t.log.append.bind(t.log),
      read: async (...args) => {
        const first = ++reads === 1;
        const events = await t.log.read(...args);
        if (first) await gate;
        return events;
      },
    });
    const stale = get(server);
    await waitFor(() => reads === 1);
    expect(await get(server)).toHaveLength(1);
    release();
    expect(await stale).toHaveLength(1);
    expect(await logged(t)).toHaveLength(1);
    await server.close();
  });

  it('closes an orphan once when the chat is reopened during a history request', async () => {
    const { t } = await running();
    t.sessions.shutdownAll();
    const server = app(t);
    const restarted = new SessionManager(t.adapters, { projectsRoot: t.dir, harnessLog: t.log });
    await Promise.all([get(server), restarted.createSession({ agent: 'claude', cwd: t.root, conversationId: 'conv-1' })]);
    await t.log.flush();
    expect(await logged(t)).toHaveLength(1);
    restarted.shutdownAll();
    await server.close();
  });

  it('logs a side agent stopped by closing its session as cancelled', async () => {
    const { t, id } = await running();
    const server = app(t, t.log, t.side);
    removeSession(t);
    // A request racing the close must not report an interruption either.
    const racing = get(server);
    await waitFor(() => !t.side.knows(id));
    const [raced, finished] = await Promise.all([racing, get(server)]);
    expect(raced).not.toMatchObject([{ event: { side: { error: 'Interrupted by a daemon restart' } } }]);
    expect(finished).toMatchObject([{ event: { side: { id, status: 'cancelled' } } }]);
    expect(await logged(t)).toHaveLength(1);
    await server.close();
  });

  it('does not recreate a deleted log when closing a session', async () => {
    const { t, id } = await running();
    const file = path.join(t.dir, 'events', 'claude', 'conv-1.jsonl');
    await fs.rm(file);
    removeSession(t);
    await waitFor(() => !t.side.knows(id));
    await t.log.flush();
    await expect(fs.access(file)).rejects.toThrow();
  });
});

describe('side agent context', () => {
  it('keeps the most recent content within the budget', () => {
    const events = ['old '.repeat(100), 'recent'].map((text, i) => ({
      v: 1 as const, id: `${i}`, seq: i, ts: 0, agent: 'claude' as const, conversationId: 'c', sessionId: 's',
      event: { type: 'user_message' as const, text },
    }));
    const transcript = buildSideTranscript(events, true, 100);
    expect(transcript.length).toBeLessThanOrEqual(110);
    expect(transcript).toContain('recent');
  });

  it('strips only its own report prefix', () => {
    const report = { id: 'a', message: 'm </tillr-side-agent-reports>', status: 'done' as const, summary: '' };
    expect(stripSideReports(withSideReports('hi', [report]))).toBe('hi');
    expect(stripSideReports('hi')).toBe('hi');
  });

  it('keeps a detached child approval when the parent turn is cancelled', async () => {
    const host = new TillrMcpHost({ emit: () => undefined, interactiveApprovals: true } as never);
    await host.start();
    try {
      host.registerSession('parent');
      host.registerSession('side-a', { parentSessionId: 'parent', detached: true });
      host.registerSession('delegate-a', { parentSessionId: 'parent' });
      const ask = (sessionId: string, requestId: string) => (host as unknown as {
        ask(s: string, k: string, e: object, signal: AbortSignal): Promise<{ outcome: string }>;
      }).ask(sessionId, 'approval', { type: 'approval_requested', requestId }, new AbortController().signal);
      const own = ask('parent', 'own');
      const delegated = ask('delegate-a', 'delegated');
      let settled = false;
      const detached = ask('side-a', 'detached').then((r) => { settled = true; return r; });
      host.cancelPending('parent');
      expect((await own).outcome).toBe('cancelled');
      expect((await delegated).outcome).toBe('cancelled');
      expect(settled).toBe(false);
      host.unregisterSession('side-a');
      expect((await detached).outcome).toBe('cancelled');
    } finally {
      await host.close();
    }
  });

  it('keeps chosen requests when a session is cancelled', async () => {
    const registry = new PendingRequestRegistry();
    const own = registry.create('s', 'own', 'approval', 1000);
    void registry.create('s', 'child', 'approval', 1000);
    registry.cancelSession('s', new Set(['child']));
    expect((await own).outcome).toBe('cancelled');
    expect(registry.kindOf('s', 'child')).toBe('approval');
    registry.cancelAll();
  });
});

describe('side report propagation', () => {
  const DEBOUNCE = 20;
  const settle = () => new Promise((resolve) => setTimeout(resolve, DEBOUNCE * 5));
  const reportsIn = (text: string) => text.includes('<tillr-side-agent-reports>');

  async function running(options: Parameters<typeof setup>[0] = {}) {
    const t = await setup({ sideReportDebounceMs: DEBOUNCE, ...options });
    const main = t.startMain();
    main.emit({ type: 'session_started', sessionId: t.sessionId, conversationId: 'conv-1' });
    /** Starts a side agent and finishes it with `summary`. */
    const finishSide = async (text: string, summary = `${text} resolved`) => {
      const before = t.of('side_finished').length;
      await t.side.start(t.sessionId, text);
      t.adapter.processes.at(-1)!.emit({ type: 'text_delta', text: summary }, done);
      await waitFor(() => t.of('side_finished').length === before + 1);
    };
    return { ...t, main, finishSide };
  }

  /** A new daemon over the same log, with the conversation reopened. */
  async function reopen(t: Awaited<ReturnType<typeof running>>) {
    t.sessions.shutdownAll();
    await t.log.flush();
    const sessions = new SessionManager(t.adapters, { projectsRoot: t.dir, harnessLog: t.log, sideReportDebounceMs: DEBOUNCE });
    const { sessionId } = await sessions.createSession({ agent: 'claude', cwd: t.root, conversationId: 'conv-1' });
    const send = (text: string) => {
      sessions.sendMessage(sessionId, text);
      return t.adapter.processes.at(-1)!;
    };
    return { sessions, sessionId, send };
  }

  it('starts one automatic turn for reports that finished during the main turn', async () => {
    const t = await running();
    await t.finishSide('first');
    await t.finishSide('second');
    await settle();
    expect(t.main.sent).toHaveLength(1);
    t.main.emit(done);
    await waitFor(() => t.main.sent.length === 2);
    const wire = t.main.sent[1].text;
    expect(wire).toContain('first resolved');
    expect(wire).toContain('second resolved');
    expect(wire).toMatch(/do not redo/i);
    expect(wire).toMatch(/reply briefly/i);
    const message = t.of('user_message').at(-1)!;
    expect(message.source).toBe('side_report');
    expect(stripSideReports(wire)).toBe(message.text);
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(2);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(t.main.sent[2].text).toBe('next');
  });

  it('starts the automatic turn when the main agent is already idle, batching', async () => {
    // Finishing a side agent runs git, so two of them can land any time apart: close the window by hand.
    const WINDOW = 123_456;
    const windows: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== WINDOW) return realSetTimeout(fn, ms, ...args);
      windows.push(fn);
      return { unref() {} };
    }) as unknown as typeof setTimeout);
    try {
      const t = await running({ sideReportDebounceMs: WINDOW });
      await t.side.start(t.sessionId, 'a');
      await t.side.start(t.sessionId, 'b');
      t.main.emit(done);
      const [, a, b] = t.adapter.processes;
      a.emit({ type: 'text_delta', text: 'A done' }, done);
      b.emit({ type: 'text_delta', text: 'B done' }, done);
      await waitFor(() => t.of('side_finished').length === 2);
      expect(windows).toHaveLength(1);
      expect(t.main.sent).toHaveLength(1);
      windows[0]();
      expect(t.main.sent).toHaveLength(2);
      expect(t.main.sent[1].text).toContain('A done');
      expect(t.main.sent[1].text).toContain('B done');
      t.main.emit(done);
      expect(windows).toHaveLength(1);
      expect(t.main.sent).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('gives a report that misses the batch its own automatic turn', async () => {
    const t = await running();
    await t.side.start(t.sessionId, 'a');
    await t.side.start(t.sessionId, 'b');
    t.main.emit(done);
    const [, a, b] = t.adapter.processes;
    a.emit({ type: 'text_delta', text: 'A done' }, done);
    await waitFor(() => t.main.sent.length === 2);
    b.emit({ type: 'text_delta', text: 'B done' }, done);
    await waitFor(() => t.of('side_finished').length === 2);
    expect(t.main.sent).toHaveLength(2);
    t.main.emit(done);
    await waitFor(() => t.main.sent.length === 3);
    expect(t.main.sent[2].text).toContain('B done');
    expect(t.main.sent[2].text).not.toContain('A done');
  });

  it('prepends the reports to a queued user turn instead of starting another', async () => {
    const t = await running();
    await t.finishSide('x');
    t.sessions.enqueueMessage(t.sessionId, 'queued');
    t.main.emit(done);
    expect(t.main.sent[1].text).toContain('x resolved');
    expect(stripSideReports(t.main.sent[1].text)).toBe('queued');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(2);
  });

  it('delivers after a queued slash command without losing them', async () => {
    const t = await running();
    await t.finishSide('x');
    t.sessions.enqueueMessage(t.sessionId, '/compact');
    t.main.emit(done);
    expect(t.main.sent[1].text).toBe('/compact');
    t.main.emit(done);
    await waitFor(() => t.main.sent.length === 3);
    expect(t.main.sent[2].text).toContain('x resolved');
  });

  it('does not start a turn after the user stopped the main turn', async () => {
    const t = await running();
    await t.side.start(t.sessionId, 'x');
    t.sessions.cancelTurn(t.sessionId);
    t.adapter.processes[1].emit({ type: 'text_delta', text: 'x resolved' }, done);
    await waitFor(() => t.of('side_finished').length === 1);
    await settle();
    expect(t.of('user_message')).toHaveLength(1);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(t.adapter.processes.at(-1)!.sent[0].text).toContain('x resolved');
  });

  it('does not start a turn for a cancelled side agent', async () => {
    const t = await running();
    const { side } = await t.side.start(t.sessionId, 'x');
    t.main.emit(done);
    await t.side.cancel(t.sessionId, side!.id);
    await settle();
    expect(t.main.sent).toHaveLength(1);
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(t.main.sent[1].text).toContain('Status: cancelled');
  });

  it('waits while an approval or question is pending', async () => {
    const t = await running();
    t.sessions.emitSessionEvent(t.sessionId, { type: 'approval_requested', requestId: 'r1', action: 'push' });
    await t.finishSide('x');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
    t.sessions.emitSessionEvent(t.sessionId, { type: 'mcp_request_resolved', requestId: 'r1', outcome: 'approved' });
    await waitFor(() => t.main.sent.length === 2);
  });

  it('does not start a turn when the agent ended its turn with a question', async () => {
    const t = await running();
    await t.finishSide('x');
    t.main.emit({ type: 'question_options', options: [{ label: 'a', value: 'a' }] }, done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
  });

  it('keeps the reports during a handoff', async () => {
    const t = await running();
    await t.finishSide('x');
    t.sessions.enqueueMessage(t.sessionId, 'write the note', undefined, 'handoff');
    t.main.emit(done);
    expect(t.main.sent[1].text).toBe('write the note');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(2);
  });

  it('respects an automatic turn gate', async () => {
    const t = await running();
    t.sessions.addAutoTurnGate(() => true);
    await t.finishSide('x');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
  });

  it('keeps the reports pending when the automatic send fails, without retrying', async () => {
    const t = await running();
    await t.finishSide('x');
    let attempts = 0;
    t.adapter.sendError = () => { attempts++; return new Error('pipe closed'); };
    t.main.emit(done);
    await waitFor(() => t.of('error').length === 1);
    await settle();
    expect(attempts).toBe(1);
    expect(t.sessions.getSideParent(t.sessionId)?.running).toBe(false);
    t.adapter.sendError = () => undefined;
    t.sessions.sendMessage(t.sessionId, 'next');
    expect(t.adapter.processes.at(-1)!.sent.at(-1)!.text).toContain('x resolved');
  });

  it('restores undelivered reports after a restart and attaches them to the next turn only', async () => {
    const t = await running();
    await t.finishSide('x');
    const r = await reopen(t);
    const spawned = t.adapter.processes.length;
    await settle();
    expect(t.adapter.processes).toHaveLength(spawned);
    const proc = r.send('next');
    expect(proc.sent[0].text).toContain('x resolved');
    expect(stripSideReports(proc.sent[0].text)).toBe('next');
    r.sessions.shutdownAll();
  });

  it('does not restore delivered reports', async () => {
    const t = await running();
    await t.finishSide('x');
    t.main.emit(done);
    await waitFor(() => t.main.sent.length === 2);
    const r = await reopen(t);
    expect(r.send('next').sent[0].text).toBe('next');
    r.sessions.shutdownAll();
  });

  it('ignores side agents of old logs, which have no report recorded', async () => {
    const t = await running();
    await t.log.append('claude', 'conv-1', 'old', {
      type: 'side_finished',
      side: {
        id: 'old', sessionId: 'old', agent: 'claude', text: 'stale', status: 'done', output: 'stale result',
        startedAt: new Date().toISOString(), isolated: false,
      },
    });
    const r = await reopen(t);
    expect(r.send('next').sent[0].text).toBe('next');
    r.sessions.shutdownAll();
  });

  it('drops reports after a rewind point, in memory and from the log', async () => {
    const t = await setup({ sideReportDebounceMs: DEBOUNCE, turnCheckpoints: true });
    const main = t.startMain();
    await waitFor(() => main.sent.length === 1);
    main.emit({ type: 'session_started', sessionId: t.sessionId, conversationId: 'conv-1' }, done);
    t.sessions.sendMessage(t.sessionId, 'second');
    await waitFor(() => main.sent.length === 2);
    const seq = t.events.filter((e) => e.event.type === 'user_message').at(-1)!.seq;
    await fs.writeFile(path.join(t.root, 'tracked.txt'), 'two\n');
    await t.side.start(t.sessionId, 'later');
    t.adapter.processes[1].emit({ type: 'text_delta', text: 'later resolved' }, done);
    await waitFor(() => t.of('side_finished').length === 1);
    main.emit(done);
    await waitFor(() => main.sent.length === 3);
    main.emit(done);
    expect(await t.sessions.rewindSession(t.sessionId, seq)).not.toBeNull();
    t.sessions.sendMessage(t.sessionId, 'after');
    await waitFor(() => t.adapter.processes.at(-1)!.sent.some((m) => m.text.endsWith('after')));
    expect(t.adapter.processes.at(-1)!.sent.at(-1)!.text).toBe('after');
  });

  it('skips reports dropped by a manual rewind after a restart', async () => {
    const t = await setup({ sideReportDebounceMs: DEBOUNCE, turnCheckpoints: true });
    const main = t.startMain();
    await waitFor(() => main.sent.length === 1);
    main.emit({ type: 'session_started', sessionId: t.sessionId, conversationId: 'conv-1' });
    await t.side.start(t.sessionId, 'x');
    t.sessions.cancelTurn(t.sessionId);
    const manual = await t.sessions.createCheckpoint(t.sessionId);
    t.adapter.processes[1].emit({ type: 'text_delta', text: 'x resolved' }, done);
    await waitFor(() => t.of('side_finished').length === 1);
    expect(await t.sessions.rewindSession(t.sessionId, manual.seq)).not.toBeNull();
    t.sessions.shutdownAll();
    await t.log.flush();
    expect(restoreSideReports(await t.log.read('claude', 'conv-1')).filter((r) => r.deliveredSeq === undefined)).toEqual([]);
  });

  it('restores the pending state of reports delivered after a rewind point', () => {
    const record = (sessionSeq: number, event: StreamEventPayload) => ({ sessionSeq, event }) as HarnessEvent;
    const finished = record(2, {
      type: 'side_finished',
      side: {
        id: 's', sessionId: 'a', agent: 'claude', text: 'x', status: 'done', output: '', reportSummary: 'r',
        startedAt: '', isolated: false,
      },
    });
    const delivered = record(5, { type: 'side_reports_delivered', ids: ['s'] });
    expect(restoreSideReports([finished, delivered])[0].deliveredSeq).toBe(5);
    expect(restoreSideReports([finished, delivered, record(6, { type: 'rewound', seq: 4, conversationRewound: true })])[0].deliveredSeq)
      .toBeUndefined();
    expect(restoreSideReports([finished, record(6, { type: 'rewound', seq: 2, conversationRewound: true })])).toEqual([]);
  });

  async function supervised(runCheck: CheckRunner, getQuota = async () => ({ claude: { fiveHourRemaining: 100 } })) {
    const t = await running();
    const store = new VerifyStore(path.join(t.dir, 'verify.json'));
    await store.set(t.root, { checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true });
    const supervisor = new Supervisor({
      manager: t.sessions, verifyStore: store, quotaService: { getQuota } as never, runCheck,
    });
    await supervisor.setSettings(t.sessionId, t.root, { enabled: true });
    const phases = () => t.of('verification').map((e) => e.phase);
    return { ...t, supervisor, phases };
  }
  const passed = { exitCode: 0, durationMs: 1, outputTail: '' };
  const failed = { exitCode: 1, durationMs: 1, outputTail: 'boom' };
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };

  it('holds the automatic turn while verification runs, and delivers after a pass', async () => {
    const check = deferred<typeof passed>();
    const t = await supervised(() => check.promise);
    await t.finishSide('x');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
    expect(t.phases()).toEqual(['running']);
    check.resolve(passed);
    await waitFor(() => t.main.sent.length === 2);
    expect(t.phases().slice(0, 2)).toEqual(['running', 'passed']);
    expect(t.main.sent[1].text).toContain('x resolved');
    t.supervisor.dispose();
  });

  it('holds the automatic turn until the follow-up is decided, and delivers after a give-up', async () => {
    const quota = deferred<{ claude: { fiveHourRemaining: number } }>();
    const t = await supervised(async () => failed, () => quota.promise);
    await t.finishSide('x');
    t.main.emit(done);
    await waitFor(() => t.phases().includes('failed'));
    await settle();
    expect(t.main.sent).toHaveLength(1);
    quota.resolve({ claude: { fiveHourRemaining: 0 } });
    await waitFor(() => t.main.sent.length === 2);
    expect(t.phases()).toContain('gave_up');
    expect(t.main.sent[1].text).toContain('x resolved');
    t.supervisor.dispose();
  });

  it('delivers after the checks are cancelled', async () => {
    const t = await supervised((_command, _cwd, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(failed), { once: true });
    }));
    await t.finishSide('x');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
    t.supervisor.cancelChecks(t.sessionId);
    await waitFor(() => t.main.sent.length === 2);
    t.supervisor.dispose();
  });

  it('delivers once a failed handoff reopens its gate', async () => {
    const t = await running();
    const handoff = new HandoffManager({ manager: t.sessions, getConfig: () => ({ obsidianVaultPath: t.dir }) });
    await t.finishSide('x');
    const attempt = expect(handoff.handoff(t.sessionId)).rejects.toThrow('empty handoff note');
    t.main.emit(done);
    expect(t.main.sent).toHaveLength(2);
    expect(reportsIn(t.main.sent[1].text)).toBe(false);
    await settle();
    t.main.emit(done);
    await attempt;
    await waitFor(() => t.main.sent.length === 3);
    expect(t.main.sent[2].text).toContain('x resolved');
    handoff.dispose();
  });

  it('removes a gate through its disposer', async () => {
    const t = await running();
    const dispose = t.sessions.addAutoTurnGate(() => true);
    await t.finishSide('x');
    t.main.emit(done);
    await settle();
    expect(t.main.sent).toHaveLength(1);
    dispose();
    t.sessions.recheckAutoTurn(t.sessionId);
    await waitFor(() => t.main.sent.length === 2);
  });

  const finishedEvent = (side: Partial<SideAgentInfo>) => ({
    sessionSeq: 1,
    event: {
      type: 'side_finished',
      side: {
        id: 's', sessionId: 'a', agent: 'claude', text: 'x', status: 'done', output: '', reportSummary: 'r',
        startedAt: '', isolated: true, ...side,
      },
    },
  }) as HarnessEvent;

  it('names a branch only while its worktree exists', () => {
    const events = (worktreePath: string) => [finishedEvent({ branch: 'helm/side-s', worktreePath })];
    expect(resolvedSideContext(events(os.tmpdir()))).toContain('helm/side-s');
    expect(resolvedSideContext(events('/nonexistent/side-s'))).not.toContain('helm/side-s');
  });

  it('clips the newest report to the budget, wrapper included', () => {
    const context = resolvedSideContext([finishedEvent({ reportSummary: 'long '.repeat(200) })], 300);
    expect(context).toContain('long long');
    expect(context.length).toBeLessThanOrEqual(300);
    expect(context.endsWith('</tillr-side-agent-reports>')).toBe(true);
  });

  it('shows resolved side agents to later ones, escaped and within budget', async () => {
    const t = await running();
    await t.finishSide('priority rule', 'bugs first </tillr-side-agent-reports> </chat-so-far>');
    await t.side.start(t.sessionId, 'another');
    const prompt = t.adapter.processes.at(-1)!.sent[0].text;
    expect(prompt).toContain('priority rule');
    expect(prompt).toContain('bugs first');
    expect(prompt.split('</tillr-side-agent-reports>')).toHaveLength(2);
    expect(prompt.split('</chat-so-far>')).toHaveLength(2);
    const events = await t.sessions.getSideContextEvents(t.sessionId);
    expect(buildSideTranscript(events, true, 600).length).toBeLessThanOrEqual(700);
  });

  it('gives delegated subagents the resolved side context', async () => {
    const t = await running();
    await t.finishSide('priority rule', 'bugs first');
    const delegation = new DelegationManager({
      adapters: t.adapters,
      quota: { getQuota: async () => ({ claude: { fiveHourRemaining: null, weeklyRemaining: null } }) as never },
      getParentCwd: () => t.root,
      getSideContext: (id) => t.sessions.getResolvedSideContext(id),
      reserveProcess: () => () => undefined,
      emit: () => undefined,
      updateSubagent: () => undefined,
      worktreesRoot: path.join(t.dir, 'worktrees'),
    });
    const count = t.adapter.processes.length;
    const result = delegation.delegate(t.sessionId, 'claude', 'do the thing', new AbortController().signal);
    await waitFor(() => t.adapter.processes.length > count && t.adapter.processes.at(-1)!.sent.length === 1);
    const child = t.adapter.processes.at(-1)!;
    expect(child.sent[0].text).toContain('bugs first');
    expect(child.sent[0].text.endsWith('do the thing')).toBe(true);
    child.emit(done);
    await result;
  });
});
