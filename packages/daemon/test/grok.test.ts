import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { GrokAdapter, resolveGrokBinary } from '../src/adapters/grokAdapter.js';
import { AGENT_TYPES } from '../src/agents.js';
import { detectGrokLogin, type CliRunner } from '../src/cliLogin.js';
import { fetchGrokModels, parseGrokModels } from '../src/models.js';
import { PROVIDER_KEY_ENV_VARS } from '../src/providerKeys.js';

const configOptions = [
  {
    id: 'model',
    category: 'model',
    options: [
      { value: 'grok-4', name: 'Grok 4' },
      { value: 'grok-4-mini', name: 'Grok 4 Mini', description: 'Fast' },
    ],
  },
  {
    id: 'reasoning_effort',
    category: 'thought_level',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
  },
  { id: 'mode', category: 'mode', options: [{ value: 'default' }, { value: 'plan' }, { value: 'yolo' }] },
];

/** Fake `grok agent stdio` that answers initialize/authenticate/session/new/session/load/set_config/prompt and records requests. */
function fakeGrok(opts: {
  sessionConfigOptions?: unknown;
  sessionModes?: unknown;
  authMethods?: Array<{ id: string }>;
  onPrompt?: (stdout: PassThrough, id: number, sessionId: string) => void;
  onPermission?: (params: Record<string, unknown>) => void;
} = {}) {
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
  let sessionId = 's1';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
      };
      if (msg.method) {
        requests.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === 'session/load' && typeof msg.params?.sessionId === 'string') {
          sessionId = msg.params.sessionId;
        }
        if (msg.method === 'session/prompt' && opts.onPrompt && msg.id !== undefined) {
          opts.onPrompt(stdout, msg.id, sessionId);
          continue;
        }
        if (msg.id !== undefined) {
          const result =
            msg.method === 'initialize'
              ? { ...(opts.authMethods ? { authMethods: opts.authMethods } : {}) }
              : msg.method === 'session/new' || msg.method === 'session/load'
                ? {
                    sessionId,
                    configOptions: opts.sessionConfigOptions ?? configOptions,
                    ...(opts.sessionModes ? { modes: opts.sessionModes } : {}),
                  }
                : {};
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        }
      } else if (msg.result) {
        opts.onPermission?.(msg.result);
      }
    }
  });
  return { child, stdin, stdout, requests };
}

describe('GrokAdapter', () => {
  it('is registered as an engine', () => {
    expect(AGENT_TYPES).toContain('grok');
    expect(MANAGED_MCP_ENGINES).toContain('grok');
    expect(PROVIDER_KEY_ENV_VARS.grok).toBe('XAI_API_KEY');
  });

  it.skipIf(process.platform === 'win32')('resolves the binary from TILLR_GROK_BIN, GROK_BIN, PATH, then ~/.grok/bin', () => {
    expect(
      resolveGrokBinary(
        { TILLR_GROK_BIN: '/tillr/grok', HELM_GROK_BIN: '/helm/grok', GROK_BIN: '/opt/grok', PATH: '/b' },
        '/h',
        () => false,
      ),
    ).toBe('/tillr/grok');
    expect(resolveGrokBinary({ HELM_GROK_BIN: '/helm/grok', GROK_BIN: '/opt/grok', PATH: '/b' }, '/h', () => false)).toBe(
      '/helm/grok',
    );
    expect(resolveGrokBinary({ GROK_BIN: '/opt/grok', PATH: '/b' }, '/h', () => false)).toBe('/opt/grok');
    expect(resolveGrokBinary({ PATH: '/a:/b' }, '/h', (f) => f === '/b/grok')).toBe('grok');
    expect(resolveGrokBinary({ PATH: '/a' }, '/h', (f) => f === '/h/.grok/bin/grok')).toBe('/h/.grok/bin/grok');
    expect(resolveGrokBinary({ PATH: '/a' }, '/h', () => false)).toBe('grok');
  });

  it('spawns `grok agent stdio` and labels ACP errors with Grok', () => {
    const { child } = fakeGrok();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new GrokAdapter(() => ({}), spawnChild as never).spawn({ cwd: '/w', binary: 'grok' } as never);
    const events: Array<{ type: string; message?: string }> = [];
    proc.onEvent((ev) => events.push(ev as never));
    child.emit('error', new Error('boom'));
    expect(events).toContainEqual({ type: 'error', message: 'Failed to start Grok ACP: boom' });
    expect(spawnChild.mock.calls[0]?.[1]).toEqual(['agent', 'stdio']);
  });

  it('starts a chat, streams reply deltas, and finishes the turn', async () => {
    const { child } = fakeGrok({
      onPrompt: (stdout, id, sid) => {
        stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } },
          }) + '\n',
        );
        stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok' } } },
          }) + '\n',
        );
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { usage: { inputTokens: 1200, outputTokens: 30 } } }) + '\n');
      },
    });
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
    } as never);
    const events: Array<Record<string, unknown>> = [];
    proc.onEvent((ev) => events.push(ev as never));
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn_complete')).toBe(true));
    expect(events).toContainEqual({ type: 'session_started', sessionId: 's1', conversationId: 's1' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'Hello ' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'Grok' });
    expect(events).toContainEqual({
      type: 'turn_complete',
      conversationId: 's1',
      costUsd: undefined,
      usage: '1.2K in | 30 out',
    });
  });

  it('approves or denies tool calls based on permission policy', async () => {
    const replies: Array<Record<string, unknown>> = [];
    const { child, stdout } = fakeGrok({ onPermission: (r) => replies.push(r) });
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
      permissionPolicy: { preset: 'strict', rules: [{ effect: 'allow', tool: 'Read' }] },
    } as never);
    stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 50,
        method: 'session/request_permission',
        params: {
          toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: '/w/a.ts' } },
          options: [
            { optionId: 'yes', kind: 'allow_once' },
            { optionId: 'no', kind: 'reject_once' },
          ],
        },
      }) + '\n',
    );
    stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 51,
        method: 'session/request_permission',
        params: {
          toolCall: { title: 'Bash', kind: 'execute', rawInput: { command: 'rm -rf /' } },
          options: [
            { optionId: 'yes', kind: 'allow_once' },
            { optionId: 'no', kind: 'reject_once' },
          ],
        },
      }) + '\n',
    );
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(replies[1]).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
    proc.kill();
  });

  it('sends session/cancel when stopping an active turn', async () => {
    let finishPrompt!: () => void;
    const { child, requests } = fakeGrok({
      onPrompt: (stdout, id) => {
        finishPrompt = () => stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
      },
    });
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
    } as never);
    proc.sendUserMessage('long task');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    proc.cancel();
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/cancel')).toBe(true));
    expect(requests.find((r) => r.method === 'session/cancel')?.params).toEqual({ sessionId: 's1' });
    finishPrompt();
    proc.kill();
  });

  it('applies model, effort (reasoning_effort/thinking fallback), and auto mode when no policy is set', async () => {
    const { child, requests } = fakeGrok();
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
      model: 'grok-4-mini',
      effort: 'xhigh',
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.find((r) => r.method === 'session/set_model')?.params).toEqual({
      sessionId: 's1',
      modelId: 'grok-4-mini',
    });
    const configs = requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configs).toContainEqual({ sessionId: 's1', configId: 'reasoning_effort', value: 'xhigh' });
    expect(configs).toContainEqual({ sessionId: 's1', configId: 'mode', value: 'yolo' });

    const fallback = fakeGrok({
      sessionConfigOptions: [
        { id: 'thinking', options: [{ value: 'low' }, { value: 'high' }] },
        { id: 'mode', options: [{ value: 'default' }, { value: 'auto' }] },
      ],
    });
    const proc2 = new GrokAdapter(() => ({}), (() => fallback.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
      effort: 'high',
    } as never);
    proc2.sendUserMessage('hi');
    await vi.waitFor(() => expect(fallback.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    const configs2 = fallback.requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configs2).toContainEqual({ sessionId: 's1', configId: 'thinking', value: 'high' });
    expect(configs2).toContainEqual({ sessionId: 's1', configId: 'mode', value: 'auto' });
  });

  it('resumes an existing session via session/load and leaves mode alone under a policy', async () => {
    const { child, requests } = fakeGrok();
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
      conversationId: 'conv-42',
      permissionPolicy: { preset: 'standard' },
    } as never);
    proc.sendUserMessage('continue');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.find((r) => r.method === 'session/load')?.params).toMatchObject({
      sessionId: 'conv-42',
      cwd: '/w',
    });
    expect(requests.some((r) => r.method === 'session/new')).toBe(false);
    expect(requests.some((r) => r.method === 'session/set_config_option')).toBe(false);
  });

  it('calls authenticate before session/new when initialize advertises authMethods', async () => {
    const authMethods = [{ id: 'cached_token' }, { id: 'xai.api_key' }];

    const cached = fakeGrok({ authMethods });
    const p1 = new GrokAdapter(() => ({}), (() => cached.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
    } as never);
    p1.sendUserMessage('hi');
    await vi.waitFor(() => expect(cached.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(cached.requests.map((r) => r.method).slice(0, 3)).toEqual(['initialize', 'authenticate', 'session/new']);
    expect(cached.requests[1]?.params).toEqual({ methodId: 'cached_token' });

    const withKey = fakeGrok({ authMethods });
    const p2 = new GrokAdapter(
      () => ({ XAI_API_KEY: 'xai-secret' }),
      (() => withKey.child as unknown as ChildProcess) as never,
    ).spawn({ cwd: '/w', binary: 'grok' } as never);
    p2.sendUserMessage('hi');
    await vi.waitFor(() => expect(withKey.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(withKey.requests.map((r) => r.method).slice(0, 3)).toEqual(['initialize', 'authenticate', 'session/new']);
    expect(withKey.requests[1]?.params).toEqual({ methodId: 'xai.api_key' });

    const none = fakeGrok({ authMethods: [] });
    const p3 = new GrokAdapter(() => ({}), (() => none.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
    } as never);
    p3.sendUserMessage('hi');
    await vi.waitFor(() => expect(none.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(none.requests.some((r) => r.method === 'authenticate')).toBe(false);
  });

  it('sets plan mode via session/set_mode and falls back max effort to xhigh', async () => {
    const { child, requests } = fakeGrok({
      sessionModes: { availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'yolo' }] },
    });
    const proc = new GrokAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'grok',
      permissionMode: 'plan',
      effort: 'max',
    } as never);
    proc.sendUserMessage('inspect');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.find((r) => r.method === 'session/set_mode')?.params).toEqual({
      sessionId: 's1',
      modeId: 'plan',
    });
    expect(requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params)).toContainEqual({
      sessionId: 's1',
      configId: 'reasoning_effort',
      value: 'xhigh',
    });
  });
});

describe('Grok models and login', () => {
  it('authenticates before session/new in fetchGrokModels when authMethods are advertised', async () => {
    const authMethods = [{ id: 'cached_token' }, { id: 'xai.api_key' }];

    const cached = fakeGrok({ authMethods });
    const r1 = await fetchGrokModels(() => ({}), (() => cached.child as unknown as ChildProcess) as never, 2_000);
    expect(cached.requests.map((r) => r.method)).toEqual(['initialize', 'authenticate', 'session/new']);
    expect(cached.requests[1]?.params).toEqual({ methodId: 'cached_token' });
    expect(r1.models.map((m) => m.value)).toEqual(['grok-4', 'grok-4-mini']);

    const withKey = fakeGrok({ authMethods });
    await fetchGrokModels(
      () => ({ XAI_API_KEY: 'xai-secret' }),
      (() => withKey.child as unknown as ChildProcess) as never,
      2_000,
    );
    expect(withKey.requests.map((r) => r.method)).toEqual(['initialize', 'authenticate', 'session/new']);
    expect(withKey.requests[1]?.params).toEqual({ methodId: 'xai.api_key' });

    const none = fakeGrok({ authMethods: [] });
    await fetchGrokModels(() => ({}), (() => none.child as unknown as ChildProcess) as never, 2_000);
    expect(none.requests.map((r) => r.method)).toEqual(['initialize', 'session/new']);
  });
  it('parses model and effort config options, falling back to availableModels', () => {
    expect(parseGrokModels({ configOptions })).toEqual([
      { value: 'grok-4', label: 'Grok 4', group: 'Grok', efforts: ['low', 'medium', 'high', 'xhigh'] },
      {
        value: 'grok-4-mini',
        label: 'Grok 4 Mini',
        description: 'Fast',
        group: 'Grok',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]);
    expect(parseGrokModels({ models: { availableModels: [{ modelId: 'grok-3', name: 'Grok 3' }] } })).toEqual([
      { value: 'grok-3', label: 'Grok 3', group: 'Grok' },
    ]);
    expect(parseGrokModels(null)).toEqual([]);
  });

  it('detects login from XAI_API_KEY or `grok models` without reading credentials', async () => {
    const noFiles = () => false;
    const unusedRunner = vi.fn<CliRunner>();
    expect(await detectGrokLogin({ XAI_API_KEY: 'xai-key' }, unusedRunner, '/fake-home', noFiles)).toBe('logged-in');
    expect(unusedRunner).not.toHaveBeenCalled();

    const okRunner = vi.fn<CliRunner>(async () => ({
      stdout: 'grok-4\ngrok-4-mini\n',
      stderr: '',
      exitCode: 0,
    }));
    expect(await detectGrokLogin({}, okRunner, '/fake-home', noFiles)).toBe('logged-in');
    expect(okRunner).toHaveBeenCalledWith('grok', ['models'], 5_000, {});

    const authErrRunner = vi.fn<CliRunner>(async () => ({
      stdout: '',
      stderr: 'Authentication required. Please log in.',
      exitCode: 1,
    }));
    expect(await detectGrokLogin({}, authErrRunner, '/fake-home', noFiles)).toBe('logged-out');

    const authErrExit0Runner = vi.fn<CliRunner>(async () => ({
      stdout: 'Not logged in',
      stderr: '',
      exitCode: 0,
    }));
    expect(await detectGrokLogin({}, authErrExit0Runner, '/fake-home', noFiles)).toBe('logged-out');

    const emptyExit0Runner = vi.fn<CliRunner>(async () => ({
      stdout: '   \n',
      stderr: '',
      exitCode: 0,
    }));
    expect(await detectGrokLogin({}, emptyExit0Runner, '/fake-home', noFiles)).toBe('unknown');

    const unknownErrRunner = vi.fn<CliRunner>(async () => ({
      stdout: '',
      stderr: 'temporary network error',
      exitCode: 1,
    }));
    expect(await detectGrokLogin({}, unknownErrRunner, '/fake-home', noFiles)).toBe('unknown');

    const missingRunner = vi.fn<CliRunner>(async () => ({
      stdout: '',
      stderr: '',
      exitCode: 1,
      spawnError: 'ENOENT',
    }));
    expect(await detectGrokLogin({}, missingRunner, '/fake-home', noFiles)).toBe('logged-out');
  });
});
