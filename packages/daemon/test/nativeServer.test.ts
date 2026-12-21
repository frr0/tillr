import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AgentAdapter } from '../src/adapters/types.js';
import type { DaemonConfig } from '../src/config.js';
import { ModelService, createDefaultModelFetchers } from '../src/models.js';
import { NativeAdapter } from '../src/native/nativeAdapter.js';
import type { ModelProvider } from '../src/native/modelProvider.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const token = 'test-secret-token-1234';
const ENV_KEYS = ['SHELLGUI_NATIVE_API_KEY', 'OPENAI_API_KEY'] as const;

const fakeProvider = (): ModelProvider => ({
  id: 'fake',
  // eslint-disable-next-line require-yield
  async *stream() {
    return;
  },
  listModels: async () => ['served-model'],
});

describe('native agent over HTTP', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let sm: SessionManager;
  let config: DaemonConfig;
  const savedEnv: Record<string, string | undefined> = {};
  const auth = { authorization: `Bearer ${token}` };

  beforeEach(async () => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-nsrv-'));
    await fs.mkdir(path.join(tmpDir, 'projA'));
    config = {
      host: '127.0.0.1',
      port: 0,
      authToken: token,
      projectsRoot: tmpDir,
      providerKeys: { native: 'sk-native-test-123456' },
    };
    const native = new NativeAdapter(() => config, () => undefined, fakeProvider);
    const stub = {} as AgentAdapter;
    sm = new SessionManager({ agy: stub, claude: stub, opencode: stub, codex: stub, native });
    app = buildServer({
      config,
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: sm,
      modelService: new ModelService(createDefaultModelFetchers(undefined, () => native.listModels())),
      extensionsHomeDir: path.join(tmpDir, 'home'),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    sm.shutdownAll();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const create = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: auth,
      payload: { cwd: path.join(tmpDir, 'projA'), ...payload },
    });

  it('accepts billingMode and arbitrary safe model ids for native sessions', async () => {
    const res = await create({ agent: 'native', billingMode: 'local', model: 'my-org/custom:7b' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ agent: 'native', billingMode: 'local', model: 'my-org/custom:7b' });
  });

  it('rejects invalid billingMode, billingMode on other agents and unsafe model ids', async () => {
    expect((await create({ agent: 'native', billingMode: 'oauth' })).statusCode).toBe(400);
    expect((await create({ agent: 'claude', billingMode: 'local' })).statusCode).toBe(400);
    expect((await create({ agent: 'native', model: '--flag' })).statusCode).toBe(400);
  });

  it('fails fast at creation when api-key mode has no key, but local mode works', async () => {
    delete config.providerKeys;
    const res = await create({ agent: 'native', billingMode: 'api-key' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/API key/);
    expect((await create({ agent: 'native', billingMode: 'local' })).statusCode).toBe(201);
  });

  it('maps a lazy NativeConfigError on send/queue to 400 instead of 500', async () => {
    const created = await create({ agent: 'native', billingMode: 'api-key' });
    expect(created.statusCode).toBe(201);
    const { sessionId } = created.json();
    delete config.providerKeys; // key disappears after creation
    const send = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      headers: auth,
      payload: { text: 'hi' },
    });
    expect(send.statusCode).toBe(400);
    expect(send.json().error).toMatch(/API key/);
  });

  it('rejects invalid native images with 400 before any user_message is emitted', async () => {
    const created = await create({ agent: 'native', billingMode: 'api-key' });
    const { sessionId } = created.json();
    const logged: string[] = [];
    const unsub = sm.subscribe(sessionId, 0, (e) => logged.push(e.event.type));
    for (const url of ['messages', 'queue']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/${url}`,
        headers: auth,
        payload: { text: 'hi', images: [{ name: 'x.pdf', mimeType: 'image/svg+xml', dataBase64: 'aGVsbG8=' }] },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/Unsupported image type/);
    }
    expect(logged).not.toContain('user_message');
    unsub();
  });

  it('returns no extensions for native and refuses to toggle them', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/extensions?agent=native', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ agent: 'native', mcps: [], plugins: [] });
    const toggle = await app.inject({
      method: 'POST',
      url: '/api/extensions/toggle',
      headers: auth,
      payload: { agent: 'native', kind: 'mcp', id: 'foo', enabled: true },
    });
    expect(toggle.statusCode).toBe(400);
    expect(toggle.json().error).toMatch(/not supported for native/);
  });
});
