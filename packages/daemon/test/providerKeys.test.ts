import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ProviderKeysResponse } from '@tillr/shared';
import {
  applyProviderKey,
  buildProviderEnv,
  getProviderKeysResponse,
  maskApiKey,
  PROVIDER_KEY_ENV_VARS,
  validateProviderKey,
} from '../src/providerKeys.js';
import { loadOrCreateConfigWithStatus, type DaemonConfig } from '../src/config.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { buildServer } from '../src/server.js';
import { SystemMonitor } from '../src/systemMonitor.js';
import { ProjectPinStore } from '../src/projectPins.js';
import { ModelService } from '../src/models.js';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';

function dummyAdapter(): AgentAdapter {
  return {
    agent: 'codex',
    buildArgs: () => [],
    spawn: (): AgentProcess => ({
      sendUserMessage() {},
      cancel() {},
      kill() {},
      onEvent() {},
      onExit() {},
    }),
  };
}

describe('providerKeys helpers', () => {
  it('masks keys without leaking raw secrets', () => {
    expect(maskApiKey('short')).toBe('••••');
    expect(maskApiKey('12345678')).toBe('••••');
    expect(maskApiKey('12345678901')).toBe('••••');
    expect(maskApiKey('sk-1234567890abcd')).toBe('sk-…abcd');
  });

  it('validates API keys and rejects newlines/null bytes', () => {
    expect(validateProviderKey(null)).toEqual({ ok: true, value: null });
    expect(validateProviderKey('')).toEqual({ ok: true, value: null });
    expect(validateProviderKey('   ')).toEqual({ ok: true, value: null });
    expect(validateProviderKey('  sk-abc123456  ')).toEqual({ ok: true, value: 'sk-abc123456' });
    expect(validateProviderKey('sk-bad\nline').ok).toBe(false);
    expect(validateProviderKey('sk-bad\rline').ok).toBe(false);
    expect(validateProviderKey('sk-bad\0byte').ok).toBe(false);
    expect(validateProviderKey(123).ok).toBe(false);
  });

  it('reads the native key from TILLR_, then legacy HELM_ and SHELLGUI_ env vars', () => {
    const source = (env: Record<string, string>) =>
      getProviderKeysResponse({}, env).keys.find((k) => k.agent === 'native');
    expect(source({ TILLR_NATIVE_API_KEY: 'sk-new-1111' })).toMatchObject({ configured: true, source: 'env' });
    expect(source({ HELM_NATIVE_API_KEY: 'sk-old-2222' })).toMatchObject({ configured: true, source: 'env' });
    expect(source({ SHELLGUI_NATIVE_API_KEY: 'sk-older-3333' })).toMatchObject({ configured: true, source: 'env' });
    expect(source({})).toMatchObject({ configured: false });
  });

  it('maps each agent to the right env var and prefers saved config keys over process.env', () => {
    expect(PROVIDER_KEY_ENV_VARS).toEqual({
      agy: 'GEMINI_API_KEY',
      claude: 'ANTHROPIC_API_KEY',
      opencode: 'OPENCODE_API_KEY',
      codex: 'OPENAI_API_KEY',
      copilot: 'COPILOT_GITHUB_TOKEN',
      kimi: 'KIMI_API_KEY',
      grok: 'XAI_API_KEY',
      mistral: 'MISTRAL_API_KEY',
      native: 'TILLR_NATIVE_API_KEY',
    });

    const baseEnv = { OPENAI_API_KEY: 'sk-envkey-9999', PATH: '/usr/bin' };
    const envWithConfig = buildProviderEnv('codex', { providerKeys: { codex: 'sk-config-1111' } }, baseEnv);
    expect(envWithConfig.OPENAI_API_KEY).toBe('sk-config-1111');
    expect(envWithConfig.FORCE_COLOR).toBe('0');
    expect(envWithConfig.PATH).toBe('/usr/bin');

    const status = getProviderKeysResponse({ providerKeys: { codex: 'sk-config-1111' } }, baseEnv);
    expect(status.keys.map((k) => k.agent)).toEqual(['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(status.keys.find((k) => k.agent === 'codex')).toEqual({
      agent: 'codex',
      envVar: 'OPENAI_API_KEY',
      configured: true,
      source: 'config',
      maskedKey: 'sk-…1111',
    });

    const cfg: Pick<DaemonConfig, 'providerKeys'> = { providerKeys: { codex: 'sk-config-1111' } };
    applyProviderKey(cfg, 'codex', null);
    expect(cfg.providerKeys).toBeUndefined();
    const afterDelete = getProviderKeysResponse(cfg, baseEnv);
    expect(afterDelete.keys.find((k) => k.agent === 'codex')).toEqual({
      agent: 'codex',
      envVar: 'OPENAI_API_KEY',
      configured: true,
      source: 'env',
      maskedKey: 'sk-…9999',
    });
  });

  it('attaches CLI login status when provided and omits it otherwise', () => {
    const withLogin = getProviderKeysResponse({}, {}, { codex: 'logged-in', claude: 'logged-out' });
    expect(withLogin.keys.find((k) => k.agent === 'codex')?.cliLogin).toBe('logged-in');
    expect(withLogin.keys.find((k) => k.agent === 'claude')?.cliLogin).toBe('logged-out');
    expect(withLogin.keys.find((k) => k.agent === 'agy')?.cliLogin).toBeUndefined();
  });
});

describe('GET/PUT /api/providers/keys', () => {
  const token = 'test-token-keys';
  let tmpDir: string;
  let configPath: string;
  let config: DaemonConfig;
  let app: FastifyInstance;
  let savedEnv: Record<string, string | undefined>;
  const headers = { authorization: `Bearer ${token}` };

  beforeEach(async () => {
    savedEnv = {};
    for (const v of [...Object.values(PROVIDER_KEY_ENV_VARS), 'HELM_NATIVE_API_KEY', 'SHELLGUI_NATIVE_API_KEY']) {
      savedEnv[v] = process.env[v];
      delete process.env[v];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-keys-'));
    configPath = path.join(tmpDir, 'nested', 'config.json');
    config = {
      host: '127.0.0.1',
      port: 7890,
      authToken: token,
      projectsRoot: tmpDir,
    };
    const adapter = dummyAdapter();
    app = buildServer({
      config,
      configPath,
      sessionManager: new SessionManager({ agy: adapter, claude: adapter, opencode: adapter, codex: adapter }),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy.json') }),
      projectPinStore: new ProjectPinStore(path.join(tmpDir, 'pins.json')),
      modelService: new ModelService({
        agy: async () => ({ agent: 'agy', models: [{ value: 'g', label: 'G', group: 'G' }] }),
        claude: async () => ({ agent: 'claude', models: [{ value: 'c', label: 'C', group: 'C' }] }),
        opencode: async () => ({ agent: 'opencode', models: [{ value: 'o', label: 'O', group: 'O' }] }),
        codex: async () => ({ agent: 'codex', models: [{ value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', group: 'Codex' }] }),
      }),
      cliLoginService: { getStatuses: async () => ({}), invalidate: () => {} },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('stores tillr-managed MCP servers, redacts secrets on GET, and keeps them on redacted PUT', async () => {
    const payload = { common: { pw: { type: 'stdio', command: 'npx', env: { K: 'topsecret' }, autoAllow: true } } };
    const put = await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain('topsecret');
    expect(config.mcpServers?.common?.pw).toMatchObject({ env: { K: 'topsecret' } });
    if (process.platform !== 'win32') expect(((await fs.stat(configPath)).mode & 0o777)).toBe(0o600);
    const got = await app.inject({ method: 'GET', url: '/api/mcp/servers', headers });
    expect(got.body).not.toContain('topsecret');
    const echoed = await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload: got.json() });
    expect(echoed.statusCode).toBe(200);
    expect(config.mcpServers?.common?.pw).toMatchObject({ env: { K: 'topsecret' } });
    const reloaded = await loadOrCreateConfigWithStatus({ configPath });
    expect(reloaded.config.mcpServers?.common?.pw).toMatchObject({ env: { K: 'topsecret' } });
    const bad = await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload: { common: { helm: { type: 'stdio', command: 'x' } } } });
    expect(bad.statusCode).toBe(400);
    const cleared = await app.inject({ method: 'PUT', url: '/api/mcp/servers', headers, payload: {} });
    expect(cleared.statusCode).toBe(200);
    expect(config.mcpServers).toBeUndefined();
  });

  it('lists unconfigured keys in AGENT_TYPES order, persists with 0600, updates live config, and clears', async () => {
    const initial = await app.inject({ method: 'GET', url: '/api/providers/keys', headers });
    expect(initial.statusCode).toBe(200);
    const initialBody = initial.json() as ProviderKeysResponse;
    expect(initialBody.keys.map((k) => k.agent)).toEqual(['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(initialBody.keys.every((k) => !k.configured && k.source === 'none')).toBe(true);

    const setRes = await app.inject({
      method: 'PUT',
      url: '/api/providers/keys/codex',
      headers,
      payload: { apiKey: '  sk-proj-secret-9876  ' },
    });
    expect(setRes.statusCode).toBe(200);
    const setBody = setRes.json() as ProviderKeysResponse;
    expect(setBody.keys.find((k) => k.agent === 'codex')).toEqual({
      agent: 'codex',
      envVar: 'OPENAI_API_KEY',
      configured: true,
      source: 'config',
      maskedKey: 'sk-…9876',
    });
    // Raw key must never appear in the HTTP response body.
    expect(setRes.body).not.toContain('sk-proj-secret-9876');

    // Live config reflects immediately.
    expect(buildProviderEnv('codex', config).OPENAI_API_KEY).toBe('sk-proj-secret-9876');

    // Persisted atomically with 0700 dir and 0600 file, preserving existing config fields.
    const stat = await fs.stat(configPath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
      const dirStat = await fs.stat(path.dirname(configPath));
      expect(dirStat.mode & 0o777).toBe(0o700);
    }
    const reloaded = await loadOrCreateConfigWithStatus({ configPath });
    expect(reloaded.created).toBe(false);
    expect(reloaded.config.authToken).toBe(token);
    expect(reloaded.config.providerKeys?.codex).toBe('sk-proj-secret-9876');

    // Clear with whitespace string.
    const clearRes = await app.inject({
      method: 'PUT',
      url: '/api/providers/keys/codex',
      headers,
      payload: { apiKey: '   ' },
    });
    expect(clearRes.statusCode).toBe(200);
    const clearBody = clearRes.json() as ProviderKeysResponse;
    expect(clearBody.keys.find((k) => k.agent === 'codex')?.source).toBe('none');
    expect(config.providerKeys).toBeUndefined();
  });

  it('rejects invalid agent, missing apiKey, and control characters with 400', async () => {
    const badAgent = await app.inject({
      method: 'PUT',
      url: '/api/providers/keys/unknown',
      headers,
      payload: { apiKey: 'sk-123456789' },
    });
    expect(badAgent.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'PUT',
      url: '/api/providers/keys/codex',
      headers,
      payload: {},
    });
    expect(missing.statusCode).toBe(400);

    const newline = await app.inject({
      method: 'PUT',
      url: '/api/providers/keys/codex',
      headers,
      payload: { apiKey: 'sk-123\nINJECT=1' },
    });
    expect(newline.statusCode).toBe(400);
  });

  it('does not mutate in-memory config.providerKeys when saveConfigAtomic fails', async () => {
    // Seed an existing key in memory.
    config.providerKeys = { codex: 'sk-existing-12345' };
    // Point configPath at an existing directory (with a blocking child) so rename/write fails.
    const badPath = path.join(tmpDir, 'blocker');
    await fs.writeFile(badPath, 'not a dir');
    const failingApp = buildServer({
      config,
      configPath: path.join(badPath, 'config.json'),
      sessionManager: new SessionManager({
        agy: dummyAdapter(),
        claude: dummyAdapter(),
        opencode: dummyAdapter(),
        codex: dummyAdapter(),
      }),
      systemMonitor: new SystemMonitor({ statePath: path.join(tmpDir, 'energy2.json') }),
      projectPinStore: new ProjectPinStore(path.join(tmpDir, 'pins2.json')),
      cliLoginService: { getStatuses: async () => ({}), invalidate: () => {} },
    });
    await failingApp.ready();
    try {
      const res = await failingApp.inject({
        method: 'PUT',
        url: '/api/providers/keys/codex',
        headers,
        payload: { apiKey: 'sk-new-should-not-persist' },
      });
      expect(res.statusCode).toBe(500);
      expect(config.providerKeys?.codex).toBe('sk-existing-12345');

      const clearRes = await failingApp.inject({
        method: 'PUT',
        url: '/api/providers/keys/codex',
        headers,
        payload: { apiKey: null },
      });
      expect(clearRes.statusCode).toBe(500);
      expect(config.providerKeys?.codex).toBe('sk-existing-12345');
    } finally {
      await failingApp.close();
    }
  });

  it('merges injected CLI login statuses and survives a failing detector', async () => {
    const makeApp = async (cliLoginService: {
      getStatuses: () => Promise<Partial<Record<string, 'logged-in' | 'logged-out'>>>;
      invalidate: () => void;
    }) => {
      const subDir = await fs.mkdtemp(path.join(tmpDir, 'status-'));
      const subApp = buildServer({
        config,
        configPath: path.join(subDir, 'config.json'),
        sessionManager: new SessionManager({
          agy: dummyAdapter(),
          claude: dummyAdapter(),
          opencode: dummyAdapter(),
          codex: dummyAdapter(),
        }),
        systemMonitor: new SystemMonitor({ statePath: path.join(subDir, 'energy.json') }),
        projectPinStore: new ProjectPinStore(path.join(subDir, 'pins.json')),
        cliLoginService: cliLoginService as never,
      });
      await subApp.ready();
      return subApp;
    };

    const okApp = await makeApp({ getStatuses: async () => ({ codex: 'logged-in' }), invalidate: () => {} });
    try {
      const res = await okApp.inject({ method: 'GET', url: '/api/providers/keys', headers });
      expect(res.statusCode).toBe(200);
      const body = res.json() as ProviderKeysResponse;
      expect(body.keys.find((k) => k.agent === 'codex')?.cliLogin).toBe('logged-in');
      expect(body.keys.find((k) => k.agent === 'agy')?.cliLogin).toBeUndefined();
    } finally {
      await okApp.close();
    }

    const failingApp = await makeApp({
      getStatuses: async () => {
        throw new Error('probe failed');
      },
      invalidate: () => {},
    });
    try {
      const res = await failingApp.inject({ method: 'GET', url: '/api/providers/keys', headers });
      expect(res.statusCode).toBe(200);
      expect((res.json() as ProviderKeysResponse).keys).toHaveLength(9);
    } finally {
      await failingApp.close();
    }
  });
});
