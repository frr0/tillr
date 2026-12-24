import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { KimiAdapter, resolveKimiBinary } from '../src/adapters/kimiAdapter.js';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { AGENT_TYPES } from '../src/agents.js';
import { detectKimiLogin } from '../src/cliLogin.js';
import { parseKimiModels } from '../src/models.js';
import { PROVIDER_KEY_ENV_VARS } from '../src/providerKeys.js';

const configOptions = [
  {
    id: 'model',
    category: 'model',
    options: [
      { value: 'kimi-code/kimi-for-coding', name: 'K2.8 Preview' },
      { value: 'kimi-code/k3', name: 'K3', description: 'Latest' },
    ],
  },
  { id: 'thinking', category: 'thought_level', options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
  { id: 'mode', category: 'mode', options: [{ value: 'default' }, { value: 'plan' }, { value: 'yolo' }] },
];

/** Fake `kimi acp` that answers initialize/session/new/set_* and records every request. */
function fakeKimi() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
      requests.push({ method: msg.method, params: msg.params });
      const result = msg.method === 'session/new' ? { sessionId: 's1', configOptions } : {};
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    }
  });
  return { child, requests };
}

describe('KimiAdapter', () => {
  it('is registered as an engine', () => {
    expect(AGENT_TYPES).toContain('kimi');
    expect(MANAGED_MCP_ENGINES).toContain('kimi');
    expect(PROVIDER_KEY_ENV_VARS.kimi).toBe('KIMI_API_KEY');
  });

  it.skipIf(process.platform === 'win32')('resolves the binary from env, PATH, then ~/.kimi-code/bin', () => {
    const saved = { t: process.env.TILLR_KIMI_BIN, k: process.env.KIMI_BIN };
    delete process.env.TILLR_KIMI_BIN;
    delete process.env.KIMI_BIN;
    try {
      expect(resolveKimiBinary('/a:/b', '/h', (f) => f === '/b/kimi')).toBe('kimi');
      expect(resolveKimiBinary('/a', '/h', (f) => f === '/h/.kimi-code/bin/kimi')).toBe('/h/.kimi-code/bin/kimi');
      expect(resolveKimiBinary('/a', '/h', () => false)).toBe('kimi');
      process.env.KIMI_BIN = '/opt/kimi';
      expect(resolveKimiBinary('/a', '/h', () => false)).toBe('/opt/kimi');
    } finally {
      if (saved.t === undefined) delete process.env.TILLR_KIMI_BIN;
      else process.env.TILLR_KIMI_BIN = saved.t;
      if (saved.k === undefined) delete process.env.KIMI_BIN;
      else process.env.KIMI_BIN = saved.k;
    }
  });

  it('labels ACP errors with Kimi and spawns `kimi acp`', () => {
    const { child } = fakeKimi();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new KimiAdapter(() => ({}), spawnChild as never).spawn({ cwd: '/w', binary: 'kimi' } as never);
    const events: Array<{ type: string; message?: string }> = [];
    proc.onEvent((ev) => events.push(ev as never));
    child.emit('error', new Error('boom'));
    expect(events).toContainEqual({ type: 'error', message: 'Failed to start Kimi ACP: boom' });
    expect(spawnChild.mock.calls[0]?.[1]).toEqual(['acp']);
  });

  it('applies model, thinking level and yolo mode when no permission policy is set', async () => {
    const { child, requests } = fakeKimi();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new KimiAdapter(() => ({}), spawnChild as never).spawn({
      cwd: '/w',
      binary: 'kimi',
      model: 'kimi-code/k3',
      effort: 'xhigh',
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.filter((r) => r.method === 'session/set_model')[0]?.params).toMatchObject({
      modelId: 'kimi-code/k3',
    });
    const configs = requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configs).toContainEqual({ sessionId: 's1', configId: 'thinking', value: 'max' });
    expect(configs).toContainEqual({ sessionId: 's1', configId: 'mode', value: 'yolo' });
  });

  it('leaves the mode alone when a permission policy is set', async () => {
    const { child, requests } = fakeKimi();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new KimiAdapter(() => ({}), spawnChild as never).spawn({
      cwd: '/w',
      binary: 'kimi',
      permissionPolicy: {},
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.some((r) => r.method === 'session/set_config_option')).toBe(false);
  });
});

describe('Kimi models and login', () => {
  it('parses the model config option, falling back to availableModels', () => {
    expect(parseKimiModels({ configOptions })).toEqual([
      { value: 'kimi-code/kimi-for-coding', label: 'K2.8 Preview', group: 'Kimi', efforts: ['low', 'high', 'max'] },
      { value: 'kimi-code/k3', label: 'K3', description: 'Latest', group: 'Kimi', efforts: ['low', 'high', 'max'] },
    ]);
    expect(parseKimiModels({ models: { availableModels: [{ modelId: 'x', name: 'X' }] } })).toEqual([
      { value: 'x', label: 'X', group: 'Kimi' },
    ]);
    expect(parseKimiModels(null)).toEqual([]);
  });

  it('detects login from the API key env var or credential files', () => {
    expect(detectKimiLogin({ KIMI_API_KEY: 'k' }, '/nonexistent')).toBe('logged-in');
    expect(detectKimiLogin({}, '/nonexistent')).toBe('logged-out');
  });
});
