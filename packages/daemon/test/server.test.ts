import { CHROME_EXTENSION_ID } from '@tillr/shared';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import type { StreamEventPayload } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { ProjectPinStore } from '../src/projectPins.js';
import { VerifyStore } from '../src/verifyStore.js';
import { SessionBusyError, SessionManager } from '../src/sessions/sessionManager.js';
import { CheckpointStore } from '../src/checkpoints.js';
import { EventEmitter } from 'node:events';
import { SystemMonitor } from '../src/systemMonitor.js';
import { KeepAwakeController } from '../src/keepAwake.js';
import { ModelService } from '../src/models.js';
import { HarnessEventLog } from '../src/harnessLog.js';
import { APK_FALLBACK_URL } from '../src/remoteAccess.js';
import { buildServer } from '../src/server.js';
import { TerminalManager } from '../src/terminals.js';

/** Turns of messages starting with "hold:" stay open until this is called. */
let releaseHeldTurns: () => void = () => {};

class EchoAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  buildArgs(): string[] {
    return [];
  }
  spawn(): AgentProcess {
    const listeners = new Set<(ev: StreamEventPayload) => void>();
    return {
      sendUserMessage(text: string) {
        const reply = () => {
          for (const cb of listeners) {
            cb({ type: 'text_delta', text: `Reply: ${text}` });
            cb({ type: 'turn_complete', conversationId: 'c1' });
          }
        };
        if (text.startsWith('hold:')) releaseHeldTurns = reply;
        else setTimeout(reply, 5);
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

describe('ticket paths', () => {
  it('does not let a ticket open a route that only normalizes to its path', async () => {
    const token = 'ticket-path-token';
    const app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: os.tmpdir() },
      sessionManager: new SessionManager({}),
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as { port: number };
    const issued = await app.inject({
      method: 'POST', url: '/api/auth/ticket', headers: { authorization: `Bearer ${token}` }, payload: { purpose: 'apk' },
    });
    // Raw request: clients would resolve the dot segment before sending it.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .request({ port, method: 'DELETE', path: `/api/sessions/..\\apk?ticket=${issued.json().ticket}` }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(401);
    await app.close();
  });
});

describe('daemon HTTP/WS server', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let sessionManager: SessionManager;
  let worktreesRoot: string;
  const token = 'test-secret-token-1234';

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'helm-srv-')));
    await fs.mkdir(path.join(tmpDir, 'projA'));
    const adapter = new EchoAdapter();
    worktreesRoot = path.join(tmpDir, 'worktrees');
    sessionManager = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { worktreesRoot },
    );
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
      delegationManager: {
        cancel: async (_parentId, delegationId) => delegationId === '0123456789ab',
        log: async (_parentId, delegationId) => delegationId === '0123456789ab' ? [] : null,
        diff: async (_parentId, delegationId) => delegationId === '0123456789ab' ? 'diff --git a/a b/a' : null,
        discard: async (_parentId, delegationId) => delegationId === '0123456789ab',
      },
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy.json') }),
      modelService: new ModelService({
        claude: async () => ({
          agent: 'claude',
          models: [{ value: 'haiku', label: 'Haiku', group: 'Current models' }],
        }),
        opencode: async () => ({
          agent: 'opencode',
          models: [{ value: 'opencode/big-pickle', label: 'Big Pickle', group: 'OpenCode free', efforts: [] }],
        }),
        codex: async () => ({
          agent: 'codex',
          models: [{ value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', group: 'Codex', efforts: ['low', 'medium', 'high', 'xhigh'] }],
        }),
        agy: async () => ({
          agent: 'agy',
          models: [
            { value: 'gemini-4', label: 'Gemini 4', group: 'Gemini' },
            { value: 'helium', label: 'Helium', group: 'Gemini', efforts: ['low', 'xhigh'] },
            { value: 'orchestrator', label: 'Orchestrator', group: 'Gemini', efforts: [] },
          ],
        }),
      }),
      projectPinStore: new ProjectPinStore(path.join(tmpDir, 'pins.json')),
      verifyStore: new VerifyStore(path.join(tmpDir, 'verify.json')),
      brainDir: path.join(tmpDir, 'brain'),
      claudeProjectsDir: path.join(tmpDir, 'claude'),
      opencodeDbPath: path.join(tmpDir, 'opencode.db'),
      codexSessionsDir: path.join(tmpDir, 'codex-sessions'),
      agySummariesDbPath: path.join(tmpDir, 'agy-summaries.db'),
      // Keeps /api/extensions from reading the developer's real agent configs.
      extensionsHomeDir: path.join(tmpDir, 'home'),
      // Plain sh keeps PTY tests hermetic (login rc files may exec tmux or print banners).
      terminalManager: new TerminalManager({ shell: '/bin/sh', login: false }),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    sessionManager.shutdownAll();
    // Windows keeps a killed check's cwd locked for a moment.
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it('flags automated chats in the conversation list', async () => {
    const dir = path.join(tmpDir, 'claude', 'proj');
    await fs.mkdir(dir, { recursive: true });
    const line = (prompt: string) =>
      JSON.stringify({
        type: 'user',
        cwd: path.join(tmpDir, 'projA'),
        entrypoint: 'cli',
        timestamp: '2026-12-10T00:00:00Z',
        message: { role: 'user', content: prompt },
      }) + '\n';
    await fs.writeFile(path.join(dir, 'mine.jsonl'), line('Fix the bug'));
    await fs.writeFile(path.join(dir, 'rev.jsonl'), line('You are an independent reviewer. Check this.'));
    const res = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { authorization: `Bearer ${token}` },
    });
    const byId = new Map((res.json() as Array<{ id: string; automated?: boolean }>).map((c) => [c.id, c.automated]));
    expect(byId.get('mine')).toBeUndefined();
    expect(byId.get('rev')).toBe(true);
  });

  it('adds subagent and background task counts to the conversation list', async () => {
    const dir = path.join(tmpDir, 'claude', 'proj');
    await fs.mkdir(dir, { recursive: true });
    for (const id of ['both', 'bg', 'none']) {
      await fs.writeFile(path.join(dir, `${id}.jsonl`), JSON.stringify({
        type: 'user',
        cwd: path.join(tmpDir, 'projA'),
        timestamp: '2026-12-10T00:00:00Z',
        message: { role: 'user', content: 'Fix the bug' },
      }) + '\n');
    }
    vi.spyOn(sessionManager, 'getRunningSubagentCounts').mockReturnValue(new Map([['both', 2]]));
    vi.spyOn(sessionManager, 'getBackgroundTaskCounts').mockReturnValue(new Map([['both', 1], ['bg', 3]]));
    const res = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { authorization: `Bearer ${token}` },
    });
    const byId = new Map((res.json() as Array<{ id: string }>).map((c) => [c.id, c]));
    expect(byId.get('both')).toMatchObject({ runningSubagents: 2, backgroundTasks: 1 });
    expect(byId.get('bg')).toMatchObject({ backgroundTasks: 3 });
    expect(byId.get('bg')).not.toHaveProperty('runningSubagents');
    expect(byId.get('none')).not.toHaveProperty('backgroundTasks');
  });

  it('adds a reusable APK ticket to the remote access status', async () => {
    const mk = (apkUrl: string | null, apkAvailable = true) => ({
      supported: true, service: 'active', enabled: true, tailscaleIp: apkUrl ? '100.1.2.3' : null,
      host: '127.0.0.1', port: 0, pairingUri: null, qrPng: null, qrText: null,
      apkUrl, apkAvailable, localOnly: false,
    });
    let current: { apkUrl: string | null; apkAvailable: boolean } = { apkUrl: 'http://100.1.2.3:1/api/apk', apkAvailable: true };
    const raApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy3.json') }),
      remoteAccess: { status: async () => mk(current.apkUrl, current.apkAvailable) as never, enable: async () => ({ accepted: true, enabled: true }), disable: async () => ({ accepted: true, enabled: false }) },
    });
    const headers = { authorization: `Bearer ${token}` };
    const get = () => raApp.inject({ method: 'GET', url: '/api/remote-access', headers });
    const first = (await get()).json();
    expect(first.apkUrlExpiresInMs).toBeGreaterThan(9 * 60_000);
    const ticket = new URL(first.apkUrl).searchParams.get('ticket');
    expect(ticket).toBeTruthy();
    const second = (await get()).json();
    expect(second.apkUrl).toBe(first.apkUrl);
    for (let i = 0; i < 2; i++) {
      const res = await raApp.inject({ method: 'GET', url: `/api/apk?ticket=${ticket}` });
      expect(res.statusCode).not.toBe(401);
    }
    current = { apkUrl: APK_FALLBACK_URL, apkAvailable: false };
    const fallback = (await get()).json();
    expect(fallback.apkUrl).toBe(APK_FALLBACK_URL);
    expect(fallback.apkUrlExpiresInMs).toBeUndefined();
    current = { apkUrl: null, apkAvailable: false };
    const none = (await get()).json();
    expect(none.apkUrl).toBeNull();
    expect(none.apkUrlExpiresInMs).toBeUndefined();
    for (const badUrl of ['https://example.com/releases', 'https://evil.example/foo/api/apk', 'ftp://100.1.2.3/api/apk']) {
      current = { apkUrl: badUrl, apkAvailable: true };
      const external = (await get()).json();
      expect(external.apkUrl).toBe(badUrl);
      expect(external.apkUrlExpiresInMs).toBeUndefined();
    }
    await raApp.close();
  });

  it('reissues the reusable APK ticket only when under 2 minutes remain', async () => {
    const status = {
      supported: true, service: 'active', enabled: true, tailscaleIp: '100.1.2.3',
      host: '127.0.0.1', port: 0, pairingUri: null, qrPng: null, qrText: null,
      apkUrl: 'http://100.1.2.3:1/api/apk', apkAvailable: true, localOnly: false,
    };
    const raApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy4.json') }),
      remoteAccess: { status: async () => status as never, enable: async () => ({ accepted: true, enabled: true }), disable: async () => ({ accepted: true, enabled: false }) },
    });
    const headers = { authorization: `Bearer ${token}` };
    const get = async () => (await raApp.inject({ method: 'GET', url: '/api/remote-access', headers })).json();
    const base = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(base);
      const first = await get();
      // 3 minutes remain after 7 minutes: still above the 2 minute threshold, so it is kept.
      vi.setSystemTime(base + 7 * 60_000);
      const kept = await get();
      expect(kept.apkUrl).toBe(first.apkUrl);
      expect(kept.apkUrlExpiresInMs).toBe(3 * 60_000);
      // Under 2 minutes remain: a fresh ticket with a full TTL is issued.
      vi.setSystemTime(base + 8 * 60_000 + 1);
      const renewed = await get();
      expect(renewed.apkUrl).not.toBe(first.apkUrl);
      expect(renewed.apkUrlExpiresInMs).toBe(10 * 60_000);
    } finally {
      vi.useRealTimers();
      await raApp.close();
    }
  });

  it('serves the newest available APK from /api/apk or returns 404 when none exist', async () => {
    const prebuilt = path.join(tmpDir, 'prebuilt.apk');
    const local = path.join(tmpDir, 'local.apk');
    const apkApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy-apk.json') }),
      apkPaths: [prebuilt, local],
    });
    const headers = { authorization: `Bearer ${token}` };
    const missing = await apkApp.inject({ method: 'GET', url: '/api/apk', headers });
    expect(missing.statusCode).toBe(404);

    await fs.writeFile(local, 'local-apk');
    await fs.utimes(local, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    await fs.writeFile(prebuilt, 'prebuilt-apk');
    await fs.utimes(prebuilt, new Date(1_700_000_010_000), new Date(1_700_000_010_000));

    const res = await apkApp.inject({ method: 'GET', url: '/api/apk', headers });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.android.package-archive');
    expect(res.headers['content-disposition']).toBe('attachment; filename="tillr.apk"');
    expect(res.body).toBe('prebuilt-apk');

    await fs.utimes(local, new Date(1_700_000_020_000), new Date(1_700_000_020_000));
    const newer = await apkApp.inject({ method: 'GET', url: '/api/apk', headers });
    expect(newer.statusCode).toBe(200);
    expect(newer.body).toBe('local-apk');
    await apkApp.close();
  });

  it('serves the harness event log with validation', async () => {
    const log = new HarnessEventLog(path.join(tmpDir, 'events'));
    for (const t of ['a', 'b', 'c']) log.append('claude', 'conv-1', 's', { type: 'text_delta', text: t });
    await log.flush();
    const evApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      harnessLog: log,
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy2.json') }),
    });
    const headers = { authorization: `Bearer ${token}` };
    const get = (url: string, h: Record<string, string> = headers) =>
      evApp.inject({ method: 'GET', url, headers: h });
    const ok = await get('/api/conversations/claude/conv-1/events?sinceSeq=1&limit=1');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().events.map((e: { seq: number }) => e.seq)).toEqual([2]);
    expect((await get('/api/conversations/claude/conv-1/events', {})).statusCode).toBe(401);
    expect((await get('/api/conversations/bogus/conv-1/events')).statusCode).toBe(400);
    expect((await get('/api/conversations/claude/..%2Fx/events')).statusCode).toBe(400);
    expect((await get('/api/conversations/claude/conv-1/events?limit=abc')).statusCode).toBe(400);
    await evApp.close();
  });

  it('serves the current fork of a rewound native conversation', async () => {
    const log = new HarnessEventLog(path.join(tmpDir, 'events-native'));
    log.append('native', 'conv-n', 's', { type: 'text_delta', text: 'abandoned' });
    log.append('native', 'fork-n', 's', { type: 'text_delta', text: 'current' });
    await log.flush();
    await log.setHead('native', 'conv-n', 'fork-n', 's');
    const evApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: new SessionManager({} as never),
      harnessLog: log,
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy3.json') }),
    });
    const res = await evApp.inject({
      method: 'GET',
      url: '/api/conversations/native/conv-n/events',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.json().events.map((e: { event: { text: string } }) => e.event.text)).toEqual(['current']);
    await evApp.close();
  });

  it('rejects unauthenticated requests with 401 and accepts valid Bearer token', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/health' });
    expect(unauth.statusCode).toBe(401);

    const ok = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, projectsRoot: tmpDir });
  });

  it('lists projects and returns 400 for invalid cwd on POST /api/sessions', async () => {
    const projectsRes = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(projectsRes.statusCode).toBe(200);
    expect(projectsRes.json()).toEqual([{ name: 'projA', path: path.join(tmpDir, 'projA') }]);

    const badSession = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: path.join(tmpDir, 'does-not-exist') },
    });
    expect(badSession.statusCode).toBe(400);

    // Non-string cwd, invalid permissionMode, flag injection in model, duplicate token query, path traversal
    for (const chrome of ['yes', 1]) {
      const badChrome = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: { authorization: `Bearer ${token}` },
        payload: { agent: 'claude', cwd: path.join(tmpDir, 'projA'), chrome },
      });
      expect(badChrome.statusCode).toBe(400);
      expect(badChrome.json()).toEqual({ error: 'Invalid chrome setting' });
    }
    const chromeOther = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'agy', cwd: path.join(tmpDir, 'projA'), chrome: true },
    });
    expect(chromeOther.statusCode).toBe(400);
    expect(chromeOther.json()).toEqual({ error: 'Chrome is only available for claude' });

    const nonStringCwd = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: 123 },
    });
    expect(nonStringCwd.statusCode).toBe(400);

    const badMode = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: path.join(tmpDir, 'projA'), permissionMode: 'hacked' },
    });
    expect(badMode.statusCode).toBe(400);

    const dupToken = await app.inject({
      method: 'GET',
      url: `/api/health?token=${token}&token=other`,
    });
    expect(dupToken.statusCode).toBe(401);

    const traversal = await app.inject({
      method: 'GET',
      url: '/api/conversations/agy/..%2Fescape',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(traversal.statusCode).toBe(400);

    const execRes = await app.inject({
      method: 'POST',
      url: '/api/exec',
      headers: { authorization: `Bearer ${token}` },
      payload: { cwd: path.join(tmpDir, 'projA'), command: 'pwd' },
    });
    expect(execRes.statusCode).toBe(200);
    expect(execRes.json()).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining('projA'),
    });
  });

  it('allows the Chrome extension origin, still requiring the token', async () => {
    const origin = `chrome-extension://${CHROME_EXTENSION_ID}`;
    const ok = await app.inject({ method: 'GET', url: '/api/health', headers: { origin, authorization: `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe(origin);
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: { origin } })).statusCode).toBe(401);
    const other = await app.inject({
      method: 'GET', url: '/api/health',
      headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', authorization: `Bearer ${token}` },
    });
    expect(other.statusCode).toBe(403);
  });

  it('validates requireApprovals on POST /api/sessions', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const cwd = path.join(tmpDir, 'projA');
    const spy = vi.spyOn(sessionManager, 'createSession');
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'claude', cwd, requireApprovals: 'yes' } });
    expect(bad.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    const good = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'claude', cwd, requireApprovals: true } });
    expect(good.statusCode).toBe(201);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ requireApprovals: true }));
  });

  it('exposes authenticated delegation cancel, log, diff and discard routes', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/sessions', headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: path.join(tmpDir, 'projA') },
    });
    const { sessionId } = created.json();
    const headers = { authorization: `Bearer ${token}` };
    const base = `/api/sessions/${sessionId}/delegations/0123456789ab`;
    expect((await app.inject({ method: 'POST', url: `${base}/cancel`, headers })).json()).toEqual({ cancelled: true });
    expect((await app.inject({ method: 'GET', url: `${base}/log`, headers })).json()).toEqual({ events: [] });
    expect((await app.inject({ method: 'GET', url: `${base}/diff`, headers })).json()).toEqual({ diff: 'diff --git a/a b/a' });
    expect((await app.inject({ method: 'DELETE', url: `${base}/worktree`, headers })).json()).toEqual({ discarded: true });
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/delegations/bad/diff`, headers })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/missing/delegations/0123456789ab/log`, headers })).statusCode).toBe(404);
  });

  it('creates a session, sends a message, and streams events via WebSocket with sinceSeq replay', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: path.join(tmpDir, 'projA') },
    });
    expect(createRes.statusCode).toBe(201);
    const { sessionId } = createRes.json();

    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const ticket1Res = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: { authorization: `Bearer ${token}` },
      payload: { purpose: 'stream', sessionId },
    });
    expect(ticket1Res.statusCode).toBe(201);
    const { ticket: ticket1 } = ticket1Res.json();

    const wsUrl = addr.replace(/^http/, 'ws') + `/api/sessions/${sessionId}/stream?sinceSeq=0&ticket=${ticket1}`;

    const ws1Events: { seq: number; event: StreamEventPayload }[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = async () => {
        await app.inject({
          method: 'POST',
          url: `/api/sessions/${sessionId}/messages`,
          headers: { authorization: `Bearer ${token}` },
          payload: { text: 'ping' },
        });
      };
      ws.onmessage = (msg) => {
        const parsed = JSON.parse(String(msg.data));
        ws1Events.push(parsed);
        if (parsed.event.type === 'turn_complete') {
          ws.close();
          resolve();
        }
      };
      ws.onerror = reject;
    });

    expect(ws1Events.some((e) => e.event.type === 'text_delta' && e.event.text === 'Reply: ping')).toBe(true);

    // Reconnect with a fresh single-use ticket and sinceSeq=1; ensure only seq > 1 are replayed
    const ticket2Res = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: { authorization: `Bearer ${token}` },
      payload: { purpose: 'stream', sessionId },
    });
    expect(ticket2Res.statusCode).toBe(201);
    const { ticket: ticket2 } = ticket2Res.json();

    const ws2Events: { seq: number }[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws2 = new WebSocket(
        addr.replace(/^http/, 'ws') + `/api/sessions/${sessionId}/stream?sinceSeq=1&ticket=${ticket2}`,
      );
      ws2.onmessage = (msg) => {
        const parsed = JSON.parse(String(msg.data));
        ws2Events.push(parsed);
        if (parsed.seq === ws1Events[ws1Events.length - 1].seq) {
          ws2.close();
          resolve();
        }
      };
      ws2.onerror = reject;
    });

    expect(ws2Events.every((e) => e.seq > 1)).toBe(true);
    expect(ws2Events.length).toBe(ws1Events.filter((e) => e.seq > 1).length);
  });

  it('enforces origin allowlist, single-use scoped tickets, cwd confinement, and image validation', async () => {
    // Reject untrusted Origin
    const evilOrigin = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'https://evil.example',
      },
    });
    expect(evilOrigin.statusCode).toBe(403);

    // Allow Capacitor/localhost Origin
    const localOrigin = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'http://localhost',
      },
    });
    expect(localOrigin.statusCode).toBe(200);

    // Reject query-string master token bypass on non-stream and apk routes
    const queryBypass = await app.inject({
      method: 'POST',
      url: `/api/sessions/nonexistent/cancel?x=/stream&token=${token}`,
    });
    expect(queryBypass.statusCode).toBe(401);

    const apkWithMasterToken = await app.inject({
      method: 'GET',
      url: `/api/apk?token=${token}`,
    });
    expect(apkWithMasterToken.statusCode).toBe(401);

    // Single-use APK ticket works once (even if APK file is missing -> 404, not 401) and fails on reuse
    const apkTicketRes = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: { authorization: `Bearer ${token}` },
      payload: { purpose: 'apk' },
    });
    expect(apkTicketRes.statusCode).toBe(201);
    const { ticket: apkTicket } = apkTicketRes.json();

    const firstApkUse = await app.inject({ method: 'GET', url: `/api/apk?ticket=${apkTicket}` });
    expect(firstApkUse.statusCode).not.toBe(401);
    const secondApkUse = await app.inject({ method: 'GET', url: `/api/apk?ticket=${apkTicket}` });
    expect(secondApkUse.statusCode).toBe(401);

    // Reject cwd outside projectsRoot and home on both /api/exec and /api/sessions
    const outsideExec = await app.inject({
      method: 'POST',
      url: '/api/exec',
      headers: { authorization: `Bearer ${token}` },
      payload: { cwd: '/etc', command: 'pwd' },
    });
    expect(outsideExec.statusCode).toBe(400);

    const outsideSession = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: '/etc' },
    });
    expect(outsideSession.statusCode).toBe(400);

    // Reject malformed image attachments
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { agent: 'claude', cwd: path.join(tmpDir, 'projA') },
    });
    const { sessionId } = createRes.json();

    const badImg = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { text: 'hi', images: [{ name: 'a.png', mimeType: 'text/plain', dataBase64: 'abc' }] },
    });
    expect(badImg.statusCode).toBe(400);

    // Reject single-dot conversationId
    const dotConv = await app.inject({
      method: 'GET',
      url: '/api/conversations/agy/.',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(dotConv.statusCode).toBe(400);
  });

  it('allows every method the app uses in CORS preflight', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/projects/pinned',
        headers: { origin: 'https://localhost', 'access-control-request-method': method },
      });
      expect(res.headers['access-control-allow-methods']).toContain(method);
    }
  });

  it('pins and unpins projects and rejects unknown paths', async () => {
    const put = (payload: object) =>
      app.inject({
        method: 'PUT',
        url: '/api/projects/pinned',
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
    const projA = path.join(tmpDir, 'projA');
    const pinnedOf = (res: { json: () => { path: string; pinned?: boolean }[] }) =>
      res.json().filter((p) => p.pinned).map((p) => p.path);

    const pinned = await put({ path: projA, pinned: true });
    expect(pinned.statusCode).toBe(200);
    expect(pinnedOf(pinned)).toEqual([projA]);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pinnedOf(listed)).toEqual([projA]);

    expect((await put({ path: '/etc', pinned: true })).statusCode).toBe(400);
    expect((await put({ path: projA })).statusCode).toBe(400);
    expect(pinnedOf(await put({ path: projA, pinned: false }))).toEqual([]);
  });

  it('reports generalDir in health and accepts it as cwd without listing it', async () => {
    const root = path.join(tmpDir, 'root');
    const generalDir = path.join(tmpDir, 'data', 'General');
    await fs.mkdir(path.join(root, 'repo'), { recursive: true });
    await fs.mkdir(generalDir, { recursive: true });
    const adapter = new EchoAdapter();
    const generalApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: root, generalDir },
      projectPinStore: new ProjectPinStore(path.join(tmpDir, 'general-pins.json')),
      sessionManager: new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { projectsRoot: root, generalDir },
      ),
    });
    await generalApp.ready();
    try {
      const headers = { authorization: `Bearer ${token}` };
      const health = await generalApp.inject({ method: 'GET', url: '/api/health', headers });
      expect(health.json().generalDir).toBe(generalDir);
      const projects = await generalApp.inject({ method: 'GET', url: '/api/projects', headers });
      expect(projects.json().map((p: { name: string }) => p.name)).toEqual(['repo']);
      const created = await generalApp.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { agent: 'claude', cwd: generalDir },
      });
      expect(created.statusCode).toBeLessThan(300);
      expect(created.json().cwd).toBe(generalDir);
    } finally {
      await generalApp.close();
    }
  });

  it('rate-limits repeated failed auth attempts with 429', async () => {
    const adapter = new EchoAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const limitedApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: tmpDir },
      sessionManager: sm,
      maxAuthFailuresPerMin: 2,
    });
    await limitedApp.ready();
    try {
      expect((await limitedApp.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(401);
      expect((await limitedApp.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(401);
      const blocked = await limitedApp.inject({ method: 'GET', url: '/api/health' });
      expect(blocked.statusCode).toBe(429);
    } finally {
      await limitedApp.close();
    }
  });

  describe('valid credentials from a rate-limited IP', () => {
    const limited = async (authToken: string) => {
      const adapter = new EchoAdapter();
      const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
      const limitedApp = buildServer({
        config: { host: '127.0.0.1', port: 0, authToken, projectsRoot: tmpDir },
        sessionManager: sm,
        maxAuthFailuresPerMin: 2,
      });
      await limitedApp.ready();
      const get = (bearer: string, url = '/api/health') =>
        limitedApp.inject({ method: 'GET', url, headers: { authorization: `Bearer ${bearer}` } });
      return { limitedApp, get };
    };

    it('accepts a generated token and tickets, and keeps limiting bad ones', async () => {
      const strong = 'a1'.repeat(32);
      const { limitedApp, get } = await limited(strong);
      try {
        const issued = await limitedApp.inject({
          method: 'POST',
          url: '/api/auth/ticket',
          headers: { authorization: `Bearer ${strong}` },
          payload: { purpose: 'apk' },
        });
        expect(issued.statusCode).toBe(201);

        await get('wrong');
        await get('wrong');
        const blocked = await get('wrong');
        expect(blocked.statusCode).toBe(429);
        expect(blocked.headers['retry-after']).toBe('60');

        expect((await get(strong)).statusCode).toBe(200);
        // Past authentication: 404 only means that no APK has been built.
        const apk = await limitedApp.inject({ method: 'GET', url: `/api/apk?ticket=${issued.json().ticket}` });
        expect([200, 404]).toContain(apk.statusCode);
        expect((await get('wrong')).statusCode).toBe(429);
      } finally {
        await limitedApp.close();
      }
    });

    it('still blocks a short, guessable token before checking it', async () => {
      const { limitedApp, get } = await limited('hunter2');
      try {
        expect((await get('hunter2')).statusCode).toBe(200);
        await get('wrong');
        await get('wrong');
        expect((await get('hunter2')).statusCode).toBe(429);
      } finally {
        await limitedApp.close();
      }
    });
  });

  it('serves PC metrics on GET /api/system and updates energy settings on PATCH /api/system/energy', async () => {
    const sysRes = await app.inject({
      method: 'GET',
      url: '/api/system',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(sysRes.statusCode).toBe(200);
    const metrics = sysRes.json();
    expect(metrics.memory.totalBytes).toBeGreaterThan(0);
    expect(metrics.power.currentWatts).toBeGreaterThan(0);
    expect(metrics.energy.pricePerKwh).toBe(0.25);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/system/energy',
      headers: { authorization: `Bearer ${token}` },
      payload: { pricePerKwh: 0.35, overheadWatts: 7, reset: 'today' },
    });
    expect(patchRes.statusCode).toBe(200);
    const updated = patchRes.json();
    expect(updated.energy.pricePerKwh).toBe(0.35);
    expect(updated.power.overheadWatts).toBe(7);
    expect(updated.energy.todayKwh).toBe(0);

    const badPatch = await app.inject({
      method: 'PATCH',
      url: '/api/system/energy',
      headers: { authorization: `Bearer ${token}` },
      payload: { pricePerKwh: -1 },
    });
    expect(badPatch.statusCode).toBe(400);
    expect(metrics.keepAwake).toBeDefined();
    expect(metrics.keepAwake.enabled).toBe(false);
  });

  it('toggles keep awake on PATCH /api/system/keep-awake and validates payload', async () => {
    const keepAwakeToken = 'keep-awake-token';
    let fakeChild: import('node:events').EventEmitter | null = null;
    const controller = new KeepAwakeController({
      platform: 'linux',
      startupGraceMs: 15,
      killTimeoutMs: 50,
      spawnFn: () => {
        const child = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill(sig?: NodeJS.Signals) {
            this.signalCode = sig ?? 'SIGTERM';
            queueMicrotask(() => {
              this.emit('exit', null, this.signalCode);
              this.emit('close', null, this.signalCode);
            });
            return true;
          },
        });
        fakeChild = child;
        return child as unknown as import('node:child_process').ChildProcess;
      },
    });
    const kaApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: keepAwakeToken, projectsRoot: os.tmpdir() },
      sessionManager: new SessionManager({}),
      keepAwake: controller,
    });

    try {
      const invalidRes = await kaApp.inject({
        method: 'PATCH',
        url: '/api/system/keep-awake',
        headers: { authorization: `Bearer ${keepAwakeToken}` },
        payload: { enabled: 'yes' },
      });
      expect(invalidRes.statusCode).toBe(400);
      expect(invalidRes.json()).toEqual({ error: 'enabled must be a boolean' });

      const onRes = await kaApp.inject({
        method: 'PATCH',
        url: '/api/system/keep-awake',
        headers: { authorization: `Bearer ${keepAwakeToken}` },
        payload: { enabled: true },
      });
      expect(onRes.statusCode).toBe(200);
      expect(onRes.json().keepAwake).toEqual({
        enabled: true,
        active: true,
        supported: true,
        backend: 'systemd-inhibit',
      });
      expect(fakeChild).not.toBeNull();

      const getRes = await kaApp.inject({
        method: 'GET',
        url: '/api/system',
        headers: { authorization: `Bearer ${keepAwakeToken}` },
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json().keepAwake.active).toBe(true);

      const offRes = await kaApp.inject({
        method: 'PATCH',
        url: '/api/system/keep-awake',
        headers: { authorization: `Bearer ${keepAwakeToken}` },
        payload: { enabled: false },
      });
      expect(offRes.statusCode).toBe(200);
      expect(offRes.json().keepAwake).toEqual({
        enabled: false,
        active: false,
        supported: true,
        backend: 'systemd-inhibit',
      });
    } finally {
      await kaApp.close();
    }
  });

  it('returns error state on PATCH /api/system/keep-awake when controller fails', async () => {
    const keepAwakeToken = 'keep-awake-fail-token';
    const controller = new KeepAwakeController({
      platform: 'linux',
      startupGraceMs: 50,
      spawnFn: () => {
        const child = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          exitCode: null,
          signalCode: null,
          kill: () => true,
        });
        queueMicrotask(() => {
          child.emit('error', new Error('spawn systemd-inhibit ENOENT'));
        });
        return child as unknown as import('node:child_process').ChildProcess;
      },
    });
    const kaApp = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: keepAwakeToken, projectsRoot: os.tmpdir() },
      sessionManager: new SessionManager({}),
      keepAwake: controller,
    });

    try {
      const res = await kaApp.inject({
        method: 'PATCH',
        url: '/api/system/keep-awake',
        headers: { authorization: `Bearer ${keepAwakeToken}` },
        payload: { enabled: true },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().keepAwake).toEqual({
        enabled: false,
        active: false,
        supported: true,
        backend: 'systemd-inhibit',
        error: 'spawn systemd-inhibit ENOENT',
      });
    } finally {
      await kaApp.close();
    }
  });

  it('returns 409 to concurrent message and rewind requests during an active rewind', async () => {
    const cwd = path.join(tmpDir, 'projA');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(cwd, 'file.txt'), 'saved\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    const session = await sessionManager.createSession({ agent: 'codex', cwd });
    const store = (sessionManager as unknown as { checkpoints: CheckpointStore }).checkpoints;
    await store.snapshot(cwd, `codex:${session.sessionId}`, 1);
    let markRestoreStarted!: () => void;
    let releaseRestore!: () => void;
    const restoreStarted = new Promise<void>((resolve) => { markRestoreStarted = resolve; });
    const restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const originalRestore = store.restore.bind(store);
    store.restore = async (...args) => {
      markRestoreStarted();
      await restoreGate;
      return originalRestore(...args);
    };
    const headers = { authorization: `Bearer ${token}` };
    const rewind = app.inject({
      method: 'POST', url: `/api/sessions/${session.sessionId}/rewind`, headers, payload: { seq: 1 },
    });
    try {
      await restoreStarted;
      await expect(sessionManager.createCheckpoint(session.sessionId)).rejects.toThrow(SessionBusyError);
      const message = await app.inject({
        method: 'POST', url: `/api/sessions/${session.sessionId}/messages`, headers, payload: { text: 'during rewind' },
      });
      expect(message.statusCode).toBe(409);
      const queue = await app.inject({
        method: 'POST', url: `/api/sessions/${session.sessionId}/queue`, headers, payload: { text: 'queue during rewind' },
      });
      expect(queue.statusCode).toBe(409);
      const secondRewind = await app.inject({
        method: 'POST', url: `/api/sessions/${session.sessionId}/rewind`, headers, payload: { seq: 1 },
      });
      expect(secondRewind.statusCode).toBe(409);
    } finally {
      releaseRestore();
    }
    expect((await rewind).statusCode).toBe(200);
  });

  it('creates worktrees through the session API and validates worktree cwd and failures', async () => {
    const cwd = path.join(tmpDir, 'projA');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(cwd, 'file.txt'), 'tracked\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    const headers = { authorization: `Bearer ${token}` };
    const created = await app.inject({
      method: 'POST', url: '/api/sessions', headers,
      payload: { agent: 'claude', cwd, worktree: true },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ worktreePath: created.json().cwd, worktreeBranch: `helm/${created.json().sessionId}` });
    const revalidated = await app.inject({
      method: 'POST', url: '/api/sessions', headers,
      payload: { agent: 'claude', cwd: created.json().cwd },
    });
    expect(revalidated.statusCode).toBe(201);

    const invalid = await app.inject({
      method: 'POST', url: '/api/sessions', headers,
      payload: { agent: 'claude', cwd, worktree: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);

    const unbornCwd = path.join(tmpDir, 'unborn');
    await fs.mkdir(unbornCwd);
    execFileSync('git', ['init', '-q'], { cwd: unbornCwd, stdio: 'ignore' });
    const unborn = await app.inject({
      method: 'POST', url: '/api/sessions', headers,
      payload: { agent: 'claude', cwd: unbornCwd, worktree: true },
    });
    expect(unborn.statusCode).toBe(400);
    expect(unborn.json().error).toContain('without a commit');
  });

  it('lists checkpoints and rewinds workspace files, with 404 and 409 error paths', async () => {
    const cwd = path.join(tmpDir, 'projA');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(cwd, 'file.txt'), 'before\n');
    git('add', '.');
    git('commit', '-qm', 'initial');

    const session = await sessionManager.createSession({ agent: 'codex', cwd });
    const store = new CheckpointStore();
    await store.snapshot(cwd, `codex:${session.sessionId}`, 1);
    await fs.writeFile(path.join(cwd, 'file.txt'), 'after\n');

    const busySession = await sessionManager.createSession({ agent: 'codex', cwd });
    const busySend = await app.inject({
      method: 'POST', url: `/api/sessions/${busySession.sessionId}/messages`,
      headers: { authorization: `Bearer ${token}` }, payload: { text: 'hold: still working' },
    });
    expect(busySend.statusCode).toBe(202);
    const busy = await app.inject({
      method: 'POST', url: `/api/sessions/${busySession.sessionId}/rewind`,
      headers: { authorization: `Bearer ${token}` }, payload: { seq: 1 },
    });
    expect(busy.statusCode).toBe(409);
    releaseHeldTurns();

    const send = await app.inject({
      method: 'POST', url: `/api/sessions/${session.sessionId}/messages`,
      headers: { authorization: `Bearer ${token}` }, payload: { text: 'repeat this prompt' },
    });
    expect(send.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const listed = await app.inject({
      method: 'GET', url: `/api/sessions/${session.sessionId}/checkpoints`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().checkpoints).toMatchObject([{ seq: 1 }]);
    const missing = await app.inject({
      method: 'POST', url: `/api/sessions/${session.sessionId}/rewind`,
      headers: { authorization: `Bearer ${token}` }, payload: { seq: 404 },
    });
    expect(missing.statusCode).toBe(404);
    const rewind = await app.inject({
      method: 'POST', url: `/api/sessions/${session.sessionId}/rewind`,
      headers: { authorization: `Bearer ${token}` }, payload: { seq: 1 },
    });
    expect(rewind.statusCode).toBe(200);
    expect(rewind.json()).toMatchObject({ conversationRewound: false, prompt: 'repeat this prompt' });
    expect(rewind.json().restoredFiles).toContain('file.txt');
    expect(await fs.readFile(path.join(cwd, 'file.txt'), 'utf8')).toBe('before\n');
    expect(rewind.json().safetyRef).toContain('/safety-');
  });

  it('lists tillr-managed MCP servers as extensions for managed engines', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const before = await app.inject({ method: 'GET', url: '/api/extensions?agent=claude', headers });
    expect(before.json().mcps.some((m: { managed?: boolean }) => m.managed)).toBe(false);
    const payload = {
      common: {
        pw: { type: 'stdio', command: 'npx', args: ['-y', 'pw'], env: { K: 'topsecret' } },
        web: { type: 'http', url: 'https://u:pass@example.com/mcp?token=abc', headers: { A: 'topsecret' } },
      },
    };
    expect((await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload })).statusCode).toBe(200);
    const res = await app.inject({ method: 'GET', url: '/api/extensions?agent=claude', headers });
    expect(res.body).not.toContain('topsecret');
    expect(res.body).not.toContain('pass@');
    expect(res.body).not.toContain('abc');
    const mcps = res.json().mcps;
    expect(mcps.map((m: { id: string }) => m.id).sort()).toEqual(['pw', 'web']);
    expect(mcps.find((m: { id: string }) => m.id === 'pw')).toMatchObject({
      name: 'pw',
      enabled: true,
      managed: true,
      summary: 'npx -y pw',
    });
    for (const agent of ['opencode', 'codex', 'native'] as const) {
      const ext = await app.inject({ method: 'GET', url: `/api/extensions?agent=${agent}`, headers });
      expect(ext.json().mcps.map((m: { id: string }) => m.id).sort()).toEqual(['pw', 'web']);
    }
    expect((await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload: {} })).statusCode).toBe(200);
  });

  it('serves the extensions catalog with managed MCPs and validates toggle kinds', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const payload = { common: { pw: { type: 'http', url: 'https://u:pass@example.com/mcp?token=abc' } } };
    expect((await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload })).statusCode).toBe(200);
    const cat = await app.inject({ method: 'GET', url: '/api/extensions/catalog?agent=claude', headers });
    expect(cat.statusCode).toBe(200);
    expect(cat.body).not.toContain('pass@');
    const body = cat.json();
    expect(body.skills).toEqual([]);
    expect(body.mcps[0]).toMatchObject({ id: 'pw', managed: true, source: 'tillr', shared: true });
    const native = body.mcps.find((m: { id: string }) => m.id === 'claude.ai');
    expect(native).toMatchObject({ source: 'claude.ai', inactive: true });
    expect(native.inactiveReason).toContain('tillr-managed');
    const opencode = await app.inject({ method: 'GET', url: '/api/extensions/catalog?agent=opencode', headers });
    expect(opencode.json().mcps.map((m: { id: string }) => m.id)).toEqual(['pw']);
    expect((await app.inject({ method: 'GET', url: '/api/extensions/catalog?agent=x', headers })).statusCode).toBe(400);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/extensions/toggle',
      headers,
      payload: { agent: 'claude', kind: 'bogus', id: 'x', enabled: true },
    });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload: {} })).statusCode).toBe(200);
    const clean = await app.inject({ method: 'GET', url: '/api/extensions/catalog?agent=claude', headers });
    expect(clean.json().mcps.every((m: { inactive?: boolean }) => !m.inactive)).toBe(true);
  });

  it('serves opencode models, empty extensions and rejects its extension toggles', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const models = await app.inject({ method: 'GET', url: '/api/models?agent=opencode', headers });
    expect(models.json().models[0].value).toBe('opencode/big-pickle');
    const ext = await app.inject({ method: 'GET', url: '/api/extensions?agent=opencode', headers });
    expect(ext.json()).toEqual({ agent: 'opencode', mcps: [], plugins: [], skills: [], skillSelection: 'each' });
    const toggle = await app.inject({
      method: 'POST',
      url: '/api/extensions/toggle',
      headers,
      payload: { agent: 'opencode', kind: 'plugin', id: 'x', enabled: true },
    });
    expect(toggle.statusCode).toBe(400);
    const history = await app.inject({ method: 'GET', url: '/api/conversations/opencode/ses_abc', headers });
    expect(history.json()).toEqual([]);
  });

  it('lists models and only accepts settings the agent supports', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const list = await app.inject({ method: 'GET', url: '/api/models?agent=agy', headers });
    expect(list.json().models[0].value).toBe('gemini-4');
    const badAgent = await app.inject({ method: 'GET', url: '/api/models?agent=x', headers });
    expect(badAgent.statusCode).toBe(400);

    const create = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/sessions', headers, payload });
    const patch = (id: string, payload: object) =>
      app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, headers, payload });
    const cwd = path.join(tmpDir, 'projA');
    expect((await create({ agent: 'agy', cwd, model: 'haiku' })).statusCode).toBe(400);
    const claude = (await create({ agent: 'claude', cwd })).json().sessionId;
    const agy = (await create({ agent: 'agy', cwd })).json().sessionId;

    expect((await patch(claude, { model: 'haiku', chrome: true })).json()).toMatchObject({
      model: 'haiku',
      chrome: true,
      disableSkills: false,
      safeMode: false,
    });
    expect((await patch(claude, { model: 'gemini-4' })).statusCode).toBe(400);
    expect((await patch(claude, { chrome: 'yes' })).statusCode).toBe(400);
    expect((await patch(agy, { model: 'gemini-4' })).statusCode).toBe(200);
    expect((await patch(agy, { chrome: true })).statusCode).toBe(400);
    expect((await patch('missing', { chrome: true })).statusCode).toBe(404);

    // null goes back to the default model, and efforts the model lacks are never kept
    expect((await patch(agy, { model: 'helium', effort: 'xhigh' })).json()).toMatchObject({
      model: 'helium',
      effort: 'xhigh',
    });
    expect((await patch(agy, { effort: 'medium' })).statusCode).toBe(400);
    const reset = (await patch(agy, { model: null })).json();
    expect(reset.model).toBeUndefined();
    expect(reset.effort).toBeUndefined();
    await patch(agy, { model: 'helium', effort: 'low' });
    expect((await patch(agy, { model: null })).json().effort).toBe('low');
    expect((await patch(agy, { model: 'orchestrator' })).json().effort).toBeUndefined();
    const lite = await create({ agent: 'agy', cwd, model: 'orchestrator', effort: 'low' });
    expect(lite.statusCode).toBe(201);
    expect(lite.json().effort).toBeUndefined();
  });

  it('persists verify checks and changes supervisor settings without restarting a running session', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const cwd = path.join(tmpDir, 'projA');
    await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', lint: 'eslint .' } }));
    const queryPath = encodeURIComponent(cwd);
    const initial = await app.inject({ method: 'GET', url: `/api/projects/verify?path=${queryPath}`, headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().suggestions.map((item: { command: string }) => item.command)).toEqual(['npm test', 'npm run lint']);
    const saved = await app.inject({
      method: 'PUT', url: `/api/projects/verify?path=${queryPath}`, headers,
      payload: { checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().checks).toEqual([{ command: 'npm test', enabled: true }]);
    const tooMany = await app.inject({
      method: 'PUT', url: `/api/projects/verify?path=${queryPath}`, headers,
      payload: { checks: Array.from({ length: 21 }, (_, i) => ({ command: `c${i}`, enabled: true })), defaultEnabled: true },
    });
    expect(tooMany.statusCode).toBe(400);
    const tooLong = await app.inject({
      method: 'PUT', url: `/api/projects/verify?path=${queryPath}`, headers,
      payload: { checks: [{ command: 'x'.repeat(1001), enabled: true }], defaultEnabled: true },
    });
    expect(tooLong.statusCode).toBe(400);

    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'claude', cwd } });
    const sessionId = created.json().sessionId as string;
    expect(created.json().supervisor).toMatchObject({ enabled: true, maxRetries: 3, quotaThresholdPct: 15 });
    sessionManager.sendMessage(sessionId, 'hold: keep running');
    expect(sessionManager.getSupervisorContext(sessionId)).toBeDefined();
    const changed = await app.inject({
      method: 'PATCH', url: `/api/sessions/${sessionId}/supervisor`, headers,
      payload: { enabled: true, maxRetries: 5 },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ enabled: true, maxRetries: 5 });
    const launchSettingDuringTurn = await app.inject({
      method: 'PATCH', url: `/api/sessions/${sessionId}`, headers, payload: { safeMode: true },
    });
    expect(launchSettingDuringTurn.statusCode).toBe(409);
    expect(sessionManager.getSupervisorContext(sessionId)).toBeDefined();
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/supervisor`, headers })).json())
      .toMatchObject({ enabled: true, maxRetries: 5 });
    releaseHeldTurns();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('accepts an effort-only change while a turn is running', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const cwd = path.join(tmpDir, 'projA');
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'agy', cwd, model: 'helium', effort: 'low' } });
    const id = created.json().sessionId as string;
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, headers, payload });
    sessionManager.sendMessage(id, 'hold: keep running');

    const changed = await patch({ effort: 'xhigh' });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ effort: 'xhigh', effortPending: true });
    expect((await patch({ effort: 'medium' })).statusCode).toBe(400);
    expect((await patch({ effort: 'low', safeMode: true })).statusCode).toBe(409);
    expect((await patch({ model: 'gemini-4' })).statusCode).toBe(409);
    releaseHeldTurns();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('validates the effort again if the model changes while the request is being checked', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const cwd = path.join(tmpDir, 'projA');
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'agy', cwd, model: 'helium' } });
    const id = created.json().sessionId as string;
    const original = ModelService.prototype.supportsEffort;
    const spy = vi.spyOn(ModelService.prototype, 'supportsEffort').mockImplementationOnce(async function (this: ModelService, ...args) {
      const result = await original.apply(this, args);
      sessionManager.updateSession(id, { model: 'orchestrator' });
      return result;
    });
    const res = await app.inject({ method: 'PATCH', url: `/api/sessions/${id}`, headers, payload: { effort: 'xhigh' } });
    spy.mockRestore();
    expect(res.statusCode).toBe(400);
    expect(sessionManager.getLaunchSettings(id)).toMatchObject({ model: 'orchestrator', effort: undefined });
  });

  it('applies supervisor settings at session creation and exposes run/cancel endpoints', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const cwd = path.join(tmpDir, 'projA');
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'claude', cwd, supervisor: { maxRetries: 99 } } });
    expect(bad.statusCode).toBe(400);
    const created = await app.inject({
      method: 'POST', url: '/api/sessions', headers,
      payload: { agent: 'claude', cwd, supervisor: { enabled: true, maxRetries: 2 } },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().supervisor).toMatchObject({ enabled: true, maxRetries: 2, quotaThresholdPct: 15 });
    const id = created.json().sessionId as string;
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${id}/supervisor/cancel`, headers })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/nope/supervisor/run', headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/nope/supervisor/cancel', headers })).statusCode).toBe(404);
    await app.inject({
      method: 'PUT', url: `/api/projects/verify?path=${encodeURIComponent(cwd)}`, headers,
      payload: { checks: [], defaultEnabled: false },
    });
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${id}/supervisor/run`, headers })).statusCode).toBe(409);
  });

  // POSIX-only by nature: python PTY helper (ConPTY comes later in #178)
  it.skipIf(process.platform === 'win32')('serves real PTY terminals over an authenticated websocket', async () => {
    const auth = { authorization: `Bearer ${token}` };
    const outside = await app.inject({
      method: 'POST',
      url: '/api/terminals',
      headers: auth,
      payload: { cwd: '/etc', cols: 80, rows: 24 },
    });
    expect(outside.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/terminals',
      headers: auth,
      payload: { cwd: path.join(tmpDir, 'projA'), cols: 90, rows: 20 },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();

    const badTicket = await app.inject({
      method: 'POST',
      url: '/api/auth/ticket',
      headers: auth,
      payload: { purpose: 'terminal', sessionId: 'nope' },
    });
    expect(badTicket.statusCode).toBe(400);

    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = addr.replace(/^http/, 'ws') + `/api/terminals/${id}/stream`;

    // Without a ticket the upgrade is refused.
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(wsBase);
      ws.onerror = () => resolve();
      ws.onopen = () => {
        ws.close();
        throw new Error('unauthenticated terminal socket opened');
      };
    });

    const { ticket } = (
      await app.inject({
        method: 'POST',
        url: '/api/auth/ticket',
        headers: auth,
        payload: { purpose: 'terminal', sessionId: id },
      })
    ).json();

    let output = '';
    const control: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}?ticket=${ticket}`);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'input', data: 'pwd; stty size\r' }));
      };
      ws.onmessage = (msg) => {
        if (typeof msg.data === 'string') {
          control.push(JSON.parse(msg.data).type);
          return;
        }
        output += new TextDecoder().decode(msg.data as ArrayBuffer);
        if (output.includes('projA') && output.includes('20 90')) {
          ws.close();
          resolve();
        }
      };
      ws.onerror = reject;
    });
    expect(control[0]).toBe('replay');

    const killed = await app.inject({ method: 'DELETE', url: `/api/terminals/${id}`, headers: auth });
    expect(killed.statusCode).toBe(200);
    const gone = await app.inject({ method: 'GET', url: `/api/terminals/${id}`, headers: auth });
    expect(gone.statusCode).toBe(404);
  });
});
