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
const ENV_KEYS = ['TILLR_NATIVE_API_KEY', 'OPENAI_API_KEY'] as const;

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
  let listCalls: Array<string | undefined>;
  const auth = { authorization: `Bearer ${token}` };

  beforeEach(async () => {
    listCalls = [];
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-nsrv-'));
    await fs.mkdir(path.join(tmpDir, 'projA'));
    config = {
      host: '127.0.0.1',
      port: 0,
      authToken: token,
      projectsRoot: tmpDir,
      providerKeys: { native: 'sk-native-test-123456' },
    };
    const native = new NativeAdapter(() => config, () => undefined, (r) => ({
      ...fakeProvider(),
      listModels: async () => {
        listCalls.push(r.billingMode);
        return [`served-${r.billingMode}`];
      },
    }));
    const stub = {} as AgentAdapter;
    sm = new SessionManager({ agy: stub, claude: stub, opencode: stub, codex: stub, native });
    app = buildServer({
      config,
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: sm,
      modelService: new ModelService(createDefaultModelFetchers(undefined, (m) => native.listModels(m))),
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

  describe('native config endpoint', () => {
    const put = (payload: unknown) =>
      app.inject({ method: 'PUT', url: '/api/native/config', headers: auth, payload: payload as object });

    it('returns defaults without any key', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/native/config', headers: auth });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ billingMode: 'api-key' });
      expect(res.body).not.toContain('sk-native-test-123456');
    });

    it('requires auth', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/native/config' })).statusCode).toBe(401);
    });

    it('persists updates atomically, updates live config, clears with null, and leaks no key', async () => {
      const res = await put({
        billingMode: 'local',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-x',
        localBaseUrl: 'http://localhost:11434/v1',
        localModel: 'llama3:8b',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        billingMode: 'local',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-x',
        localBaseUrl: 'http://localhost:11434/v1',
        localModel: 'llama3:8b',
      });
      expect(res.body).not.toContain('sk-native-test-123456');
      expect(config.native?.localModel).toBe('llama3:8b');
      const onDisk = JSON.parse(await fs.readFile(path.join(tmpDir, 'config.json'), 'utf8'));
      expect(onDisk.native).toMatchObject({ billingMode: 'local', model: 'gpt-x' });

      const cleared = await put({ model: null, localModel: '' });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toEqual({
        billingMode: 'local',
        baseUrl: 'https://api.example.com/v1',
        localBaseUrl: 'http://localhost:11434/v1',
      });
      expect(config.native?.model).toBeUndefined();
    });

    it('rejects invalid input with 400 and leaves config untouched', async () => {
      for (const payload of [
        { baseUrl: 'ftp://x.example/v1' },
        { localBaseUrl: 'not a url' },
        { model: '--flag' },
        { localModel: 'bad model' },
        { billingMode: 'oauth' },
        { apiKey: 'sk-leak' },
        [],
      ]) {
        expect((await put(payload)).statusCode).toBe(400);
      }
      expect(config.native).toBeUndefined();
    });

    it('rejects control characters and credentials in URLs', async () => {
      for (const payload of [
        { baseUrl: 'https://api.example.com/v1\n' },
        { localBaseUrl: 'http://local\nhost:11434/v1' },
        { baseUrl: 'https://user:pass@api.example.com/v1' },
        { localBaseUrl: 'http://user@localhost:11434/v1' },
      ]) {
        expect((await put(payload)).statusCode).toBe(400);
      }
      expect(config.native).toBeUndefined();
    });

    it('drops config.native entirely when every field is cleared', async () => {
      expect((await put({ model: 'gpt-x' })).statusCode).toBe(200);
      expect((await put({ model: null })).statusCode).toBe(200);
      expect(config.native).toBeUndefined();
      const onDisk = JSON.parse(await fs.readFile(path.join(tmpDir, 'config.json'), 'utf8'));
      expect(onDisk.native).toBeUndefined();
    });

    it('invalidates the native model cache on update', async () => {
      const list = () => app.inject({ method: 'GET', url: '/api/models?agent=native&billingMode=local', headers: auth });
      await list();
      await list();
      expect(listCalls).toEqual(['local']);
      expect((await put({ localModel: 'llama3' })).statusCode).toBe(200);
      await list();
      expect(listCalls).toEqual(['local', 'local']);
    });

    it('forwards billingMode to model listing, validates it, and caches per mode', async () => {
      const seen: Array<string | undefined> = [];
      const native2 = new NativeAdapter(() => config, () => undefined, (r) => ({
        ...fakeProvider(),
        listModels: async () => {
          seen.push(r.billingMode);
          return [`m-${r.billingMode}`];
        },
      }));
      const svc = new ModelService(createDefaultModelFetchers(undefined, (m) => native2.listModels(m)));
      expect((await svc.getModels('native', { billingMode: 'local' })).models[0]?.value).toBe('m-local');
      expect((await svc.getModels('native', { billingMode: 'api-key' })).models[0]?.value).toBe('m-api-key');
      await svc.getModels('native', { billingMode: 'local' });
      expect(seen).toEqual(['local', 'api-key']);

      const ok = await app.inject({ method: 'GET', url: '/api/models?agent=native&billingMode=local', headers: auth });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().models.map((m: { value: string }) => m.value)).toEqual(['served-local']);
      const bad = await app.inject({ method: 'GET', url: '/api/models?agent=native&billingMode=oauth', headers: auth });
      expect(bad.statusCode).toBe(400);
      const wrongAgent = await app.inject({ method: 'GET', url: '/api/models?agent=claude&billingMode=local', headers: auth });
      expect(wrongAgent.statusCode).toBe(400);
    });
  });

  it('returns no extensions for native and refuses to toggle them', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/extensions?agent=native', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ agent: 'native', mcps: [], plugins: [], skills: [], skillSelection: 'each' });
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
