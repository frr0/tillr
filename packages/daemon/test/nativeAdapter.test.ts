import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapter } from '../src/adapters/types.js';
import { readNativeConfig } from '../src/config.js';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_LOCAL_BASE_URL,
  NativeAdapter,
  NativeConfigError,
  resolveNativeConfig,
  type ResolvedNativeConfig,
} from '../src/native/nativeAdapter.js';
import type { ModelProvider } from '../src/native/modelProvider.js';
import { NativeAgentProcess } from '../src/native/nativeProcess.js';
import { getProviderKeysResponse } from '../src/providerKeys.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const noEnv = {} as NodeJS.ProcessEnv;

function fakeProvider(models: string[] = ['m1']): ModelProvider {
  return {
    id: 'fake',
    // eslint-disable-next-line require-yield
    async *stream() {
      return;
    },
    listModels: async () => models,
  };
}

describe('resolveNativeConfig', () => {
  it('defaults to api-key mode with the OpenAI endpoint and a config key', () => {
    const r = resolveNativeConfig({ providerKeys: { native: 'sk-cfg-123456789' } }, undefined, undefined, noEnv);
    expect(r.billingMode).toBe('api-key');
    expect(r.baseUrl).toBe(DEFAULT_API_BASE_URL);
    expect(r.apiKey).toBe('sk-cfg-123456789');
  });

  it('falls back to SHELLGUI_NATIVE_API_KEY, then OPENAI_API_KEY', () => {
    expect(resolveNativeConfig({}, undefined, undefined, { SHELLGUI_NATIVE_API_KEY: 'a', OPENAI_API_KEY: 'b' }).apiKey).toBe('a');
    expect(resolveNativeConfig({}, undefined, undefined, { OPENAI_API_KEY: 'b' }).apiKey).toBe('b');
  });

  it('throws a clear error without a key in api-key mode', () => {
    expect(() => resolveNativeConfig({}, 'api-key', undefined, noEnv)).toThrow(NativeConfigError);
    expect(() => resolveNativeConfig({}, undefined, undefined, noEnv)).toThrow(/no API key/);
  });

  it('local mode needs no key and never forwards one', () => {
    const r = resolveNativeConfig(
      { providerKeys: { native: 'sk-should-not-leak' }, native: { localModel: 'llama3' } },
      'local',
      undefined,
      { OPENAI_API_KEY: 'x' },
    );
    expect(r).toEqual({ billingMode: 'local', baseUrl: DEFAULT_LOCAL_BASE_URL, model: 'llama3' });
  });

  it('uses the configured default mode unless the session overrides it', () => {
    const src = { native: { billingMode: 'local' as const } };
    expect(resolveNativeConfig(src, undefined, undefined, noEnv).billingMode).toBe('local');
    expect(resolveNativeConfig({ ...src, providerKeys: { native: 'k' } }, 'api-key', 'gpt-x', noEnv)).toMatchObject({
      billingMode: 'api-key',
      model: 'gpt-x',
    });
  });
});

describe('readNativeConfig', () => {
  it('keeps only valid string fields and a valid mode', () => {
    expect(readNativeConfig({ billingMode: 'local', baseUrl: ' http://x/v1 ', model: 5, bogus: 1 })).toEqual({
      billingMode: 'local',
      baseUrl: 'http://x/v1',
    });
    expect(readNativeConfig({ billingMode: 'oauth' })).toBeUndefined();
    expect(readNativeConfig('nope')).toBeUndefined();
  });
});

describe('NativeAdapter', () => {
  it('spawns a NativeAgentProcess with the provider built from the session mode', () => {
    const seen: ResolvedNativeConfig[] = [];
    const adapter = new NativeAdapter(
      () => ({ providerKeys: { native: 'sk-abc-1234567890' } }),
      () => undefined,
      (r) => {
        seen.push(r);
        return fakeProvider();
      },
    );
    expect(adapter.spawn({ cwd: '/tmp', billingMode: 'local' })).toBeInstanceOf(NativeAgentProcess);
    expect(seen[0]).toMatchObject({ billingMode: 'local', baseUrl: DEFAULT_LOCAL_BASE_URL });
    expect(seen[0].apiKey).toBeUndefined();
    adapter.spawn({ cwd: '/tmp', billingMode: 'api-key' });
    expect(seen[1].apiKey).toBe('sk-abc-1234567890');
  });

  it('refuses to spawn in api-key mode without a key', () => {
    const saved = { s: process.env.SHELLGUI_NATIVE_API_KEY, o: process.env.OPENAI_API_KEY };
    delete process.env.SHELLGUI_NATIVE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const adapter = new NativeAdapter(() => ({}), () => undefined, () => fakeProvider());
      expect(() => adapter.spawn({ cwd: '/tmp', billingMode: 'api-key' })).toThrow(NativeConfigError);
    } finally {
      if (saved.s !== undefined) process.env.SHELLGUI_NATIVE_API_KEY = saved.s;
      if (saved.o !== undefined) process.env.OPENAI_API_KEY = saved.o;
    }
  });

  it('lists provider models, falling back to the configured model', async () => {
    const ok = new NativeAdapter(() => ({ native: { billingMode: 'local' } }), () => undefined, () => fakeProvider(['a', 'b']));
    expect(await ok.listModels()).toEqual(['a', 'b']);
    const empty = new NativeAdapter(
      () => ({ native: { billingMode: 'local', localModel: 'cfg' } }),
      () => undefined,
      () => fakeProvider([]),
    );
    expect(await empty.listModels()).toEqual(['cfg']);
  });

  it('masks the native key in the provider keys response', () => {
    const key = 'sk-native-secret-123456';
    const res = getProviderKeysResponse({ providerKeys: { native: key } }, {});
    const info = res.keys.find((k) => k.agent === 'native')!;
    expect(info).toMatchObject({ envVar: 'SHELLGUI_NATIVE_API_KEY', configured: true, source: 'config' });
    expect(JSON.stringify(res)).not.toContain(key);
  });
});

describe('SessionManager with the native agent', () => {
  it('spawns native sessions through the adapter with the session billing mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-native-'));
    try {
      const seen: ResolvedNativeConfig[] = [];
      const native = new NativeAdapter(
        () => ({ providerKeys: { native: 'sk-abc-1234567890' } }),
        () => undefined,
        (r) => {
          seen.push(r);
          return fakeProvider();
        },
      );
      const stub = {} as AgentAdapter;
      const sm = new SessionManager({ agy: stub, claude: stub, opencode: stub, codex: stub, native });
      const created = await sm.createSession({ agent: 'native', cwd: dir, billingMode: 'local' });
      expect(created.billingMode).toBe('local');
      sm.sendMessage(created.sessionId, 'hello');
      expect(seen).toHaveLength(1);
      expect(seen[0].billingMode).toBe('local');
      const other = await sm.createSession({ agent: 'claude', cwd: dir, billingMode: 'local' });
      expect(other.billingMode).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
