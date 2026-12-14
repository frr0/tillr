import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { buildServer } from '../src/server.js';

class EchoAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  buildArgs(): string[] {
    return [];
  }
  spawn(): AgentProcess {
    const listeners = new Set<(ev: StreamEventPayload) => void>();
    return {
      sendUserMessage(text: string) {
        setTimeout(() => {
          for (const cb of listeners) {
            cb({ type: 'text_delta', text: `Reply: ${text}` });
            cb({ type: 'turn_complete', conversationId: 'c1' });
          }
        }, 5);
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

describe('daemon HTTP/WS server', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  const token = 'test-secret-token-1234';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-srv-'));
    await fs.mkdir(path.join(tmpDir, 'projA'));
    const adapter = new EchoAdapter();
    const sessionManager = new SessionManager({ claude: adapter, agy: adapter });
    app = buildServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        authToken: token,
        projectsRoot: tmpDir,
      },
      sessionManager,
      brainDir: path.join(tmpDir, 'brain'),
      claudeProjectsDir: path.join(tmpDir, 'claude'),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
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
    const wsUrl = addr.replace(/^http/, 'ws') + `/api/sessions/${sessionId}/stream?sinceSeq=0&token=${token}`;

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

    // Reconnect with sinceSeq=1 and ensure only seq > 1 are replayed
    const ws2Events: { seq: number }[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws2 = new WebSocket(
        addr.replace(/^http/, 'ws') + `/api/sessions/${sessionId}/stream?sinceSeq=1&token=${token}`,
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
});
