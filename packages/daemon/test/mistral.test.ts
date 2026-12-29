import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { MistralAdapter, resolveMistralBinary } from '../src/adapters/mistralAdapter.js';
import { AGENT_TYPES } from '../src/agents.js';
import { detectMistralLogin } from '../src/cliLogin.js';
import {
  createDefaultModelFetchers,
  fetchMistralModels,
  parseMistralModels,
} from '../src/models.js';
import { PROVIDER_KEY_ENV_VARS } from '../src/providerKeys.js';

const configOptions = [
  {
    id: 'model',
    category: 'model',
    currentValue: 'devstral-2',
    options: [
      { value: 'devstral-2', name: 'Devstral 2', description: 'Flagship coding model' },
      { value: 'devstral-small-2', name: 'Devstral Small 2' },
    ],
  },
  {
    id: 'thinking',
    category: 'thought_level',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  },
  {
    id: 'mode',
    category: 'mode',
    options: [{ value: 'default' }, { value: 'plan' }, { value: 'auto-approve' }],
  },
];

/** Fake `vibe-acp` that answers initialize/session/new/session/load/set_config_option/prompt and records requests. */
function fakeMistral(opts: {
  sessionConfigOptions?: unknown;
  sessionModes?: unknown;
  onSetConfigOption?: (params: Record<string, unknown>) => Record<string, unknown>;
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
  let sessionId = 'm1';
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
              ? {}
              : msg.method === 'session/new' || msg.method === 'session/load'
                ? {
                    sessionId,
                    configOptions: opts.sessionConfigOptions ?? configOptions,
                    ...(opts.sessionModes ? { modes: opts.sessionModes } : {}),
                  }
                : msg.method === 'session/set_config_option' && opts.onSetConfigOption
                  ? opts.onSetConfigOption(msg.params ?? {})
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

describe('MistralAdapter', () => {
  it('is registered as an engine', () => {
    expect(AGENT_TYPES).toContain('mistral');
    expect(MANAGED_MCP_ENGINES).toContain('mistral');
    expect(PROVIDER_KEY_ENV_VARS.mistral).toBe('MISTRAL_API_KEY');
  });

  it.skipIf(process.platform === 'win32')(
    'resolves binary from TILLR_VIBE_ACP_BIN, HELM_VIBE_ACP_BIN, VIBE_ACP_BIN, PATH, then ~/.local/bin/vibe-acp',
    () => {
      expect(
        resolveMistralBinary(
          {
            TILLR_VIBE_ACP_BIN: '/tillr/vibe-acp',
            HELM_VIBE_ACP_BIN: '/helm/vibe-acp',
            VIBE_ACP_BIN: '/opt/vibe-acp',
            PATH: '/b',
          },
          '/h',
          () => false,
        ),
      ).toBe('/tillr/vibe-acp');
      expect(
        resolveMistralBinary(
          { HELM_VIBE_ACP_BIN: '/helm/vibe-acp', VIBE_ACP_BIN: '/opt/vibe-acp', PATH: '/b' },
          '/h',
          () => false,
        ),
      ).toBe('/helm/vibe-acp');
      expect(resolveMistralBinary({ VIBE_ACP_BIN: '/opt/vibe-acp', PATH: '/b' }, '/h', () => false)).toBe(
        '/opt/vibe-acp',
      );
      expect(resolveMistralBinary({ PATH: '/a:/b' }, '/h', (f) => f === '/b/vibe-acp')).toBe('vibe-acp');
      expect(resolveMistralBinary({ PATH: '/a' }, '/h', (f) => f === '/h/.local/bin/vibe-acp')).toBe(
        '/h/.local/bin/vibe-acp',
      );
      expect(resolveMistralBinary({ PATH: '/a' }, '/h', () => false)).toBe('vibe-acp');
    },
  );

  it('honors TILLR_VIBE_ACP_BIN on non-process.env objects and spawns `vibe-acp` with no args', () => {
    const { child } = fakeMistral();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new MistralAdapter(
      () => ({ TILLR_VIBE_ACP_BIN: '/custom/vibe-acp', MISTRAL_API_KEY: 'ms-secret' }),
      spawnChild as never,
    ).spawn({ cwd: '/w' } as never);
    const events: Array<{ type: string; message?: string }> = [];
    proc.onEvent((ev) => events.push(ev as never));
    child.emit('error', new Error('boom'));
    expect(events).toContainEqual({ type: 'error', message: 'Failed to start Mistral ACP: boom' });
    expect(spawnChild.mock.calls[0]?.[0]).toBe('/custom/vibe-acp');
    expect(spawnChild.mock.calls[0]?.[1]).toEqual([]);
  });

  it('starts a chat, streams reply deltas, and finishes the turn', async () => {
    const { child } = fakeMistral({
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
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Mistral' } } },
          }) + '\n',
        );
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { usage: { inputTokens: 1500, outputTokens: 45 } } }) + '\n');
      },
    });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
    } as never);
    const events: Array<Record<string, unknown>> = [];
    proc.onEvent((ev) => events.push(ev as never));
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn_complete')).toBe(true));
    expect(events).toContainEqual({ type: 'session_started', sessionId: 'm1', conversationId: 'm1' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'Hello ' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'Mistral' });
    expect(events).toContainEqual({
      type: 'turn_complete',
      conversationId: 'm1',
      costUsd: undefined,
      usage: '1.5K in | 45 out',
    });
  });

  it('approves or denies tool calls based on permission policy', async () => {
    const replies: Array<Record<string, unknown>> = [];
    const { child, stdout } = fakeMistral({ onPermission: (r) => replies.push(r) });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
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

  it('wires tillrMcp into session/new and passes hook env vars to the spawned child', async () => {
    const { child, requests } = fakeMistral();
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new MistralAdapter(() => ({ MISTRAL_API_KEY: 'ms-key' }), spawnChild as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      tillrMcp: { url: 'http://127.0.0.1:4123/mcp', token: 'tok-1', hookUrl: 'http://127.0.0.1:4123/hook' },
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    const spawnOpts = spawnChild.mock.calls[0]?.[2] as { env: Record<string, string | undefined> };
    expect(spawnOpts.env.TILLR_HOOK_URL).toBe('http://127.0.0.1:4123/hook');
    expect(spawnOpts.env.TILLR_HOOK_TOKEN).toBe('tok-1');
    expect(spawnOpts.env.MISTRAL_API_KEY).toBe('ms-key');
    expect(requests.find((r) => r.method === 'session/new')?.params.mcpServers).toEqual([
      {
        type: 'http',
        name: 'tillr',
        url: 'http://127.0.0.1:4123/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer tok-1' }],
      },
    ]);
  });

  it('applies model via configOptions, uses updated per-model thinking levels, and sets auto-approve mode', async () => {
    const { child, requests } = fakeMistral({
      onSetConfigOption: (params) => {
        if (params.configId === 'model' && params.value === 'devstral-small-2') {
          return {
            configOptions: [
              configOptions[0],
              { id: 'thinking', category: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }] },
              configOptions[2],
            ],
          };
        }
        return {};
      },
    });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      model: 'devstral-small-2',
      effort: 'high',
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    const configs = requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configs).toContainEqual({ sessionId: 'm1', configId: 'model', value: 'devstral-small-2' });
    // `high` was removed from the updated per-model thinking options for devstral-small-2, so it must not be sent.
    expect(configs.some((c) => c.configId === 'thinking')).toBe(false);
    expect(configs).toContainEqual({ sessionId: 'm1', configId: 'mode', value: 'auto-approve' });
    expect(requests.some((r) => r.method === 'session/set_model')).toBe(false);

    const withHigh = fakeMistral({
      sessionConfigOptions: [
        configOptions[0],
        { id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
        { id: 'mode', options: [{ value: 'default' }, { value: 'auto' }] },
      ],
    });
    const proc2 = new MistralAdapter(() => ({}), (() => withHigh.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      model: 'devstral-2',
      effort: 'xhigh',
    } as never);
    proc2.sendUserMessage('hi');
    await vi.waitFor(() => expect(withHigh.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    const configs2 = withHigh.requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params);
    expect(configs2).toContainEqual({ sessionId: 'm1', configId: 'model', value: 'devstral-2' });
    expect(configs2).toContainEqual({ sessionId: 'm1', configId: 'thought_level', value: 'high' });
    expect(configs2).toContainEqual({ sessionId: 'm1', configId: 'mode', value: 'auto' });
  });

  it('sets plan mode via session/set_mode and leaves mode alone under a non-strict policy', async () => {
    const plan = fakeMistral({
      sessionModes: { availableModes: [{ id: 'default' }, { id: 'plan' }, { id: 'auto-approve' }] },
    });
    const p1 = new MistralAdapter(() => ({}), (() => plan.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      permissionMode: 'plan',
    } as never);
    p1.sendUserMessage('inspect');
    await vi.waitFor(() => expect(plan.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(plan.requests.find((r) => r.method === 'session/set_mode')?.params).toEqual({
      sessionId: 'm1',
      modeId: 'plan',
    });

    const resumed = fakeMistral();
    const p2 = new MistralAdapter(() => ({}), (() => resumed.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      conversationId: 'conv-7',
      permissionPolicy: { preset: 'standard' },
    } as never);
    p2.sendUserMessage('continue');
    await vi.waitFor(() => expect(resumed.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(resumed.requests.find((r) => r.method === 'session/load')?.params).toMatchObject({
      sessionId: 'conv-7',
      cwd: '/w',
    });
    expect(resumed.requests.some((r) => r.method === 'session/new')).toBe(false);
    expect(resumed.requests.some((r) => r.method === 'session/set_config_option')).toBe(false);
  });

  it('sets plan mode via the mode configOption when availableModes is absent', async () => {
    const plan = fakeMistral();
    const proc = new MistralAdapter(() => ({}), (() => plan.child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      permissionMode: 'plan',
    } as never);
    proc.sendUserMessage('inspect');
    await vi.waitFor(() => expect(plan.requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(plan.requests.some((r) => r.method === 'session/set_mode')).toBe(false);
    expect(plan.requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params)).toEqual([
      { sessionId: 'm1', configId: 'mode', value: 'plan' },
    ]);
  });

  it('uses configOptions refreshed by the thinking reply for subsequent mode selection', async () => {
    const { child, requests } = fakeMistral({
      sessionConfigOptions: [
        configOptions[0],
        configOptions[1],
        { id: 'mode', category: 'mode', options: [{ value: 'default' }] },
      ],
      onSetConfigOption: (params) => {
        if (params.configId === 'thinking' && params.value === 'high') {
          return {
            configOptions: [
              configOptions[0],
              configOptions[1],
              { id: 'mode', category: 'mode', options: [{ value: 'default' }, { value: 'auto-approve' }] },
            ],
          };
        }
        return {};
      },
    });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      effort: 'high',
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params)).toEqual([
      { sessionId: 'm1', configId: 'thinking', value: 'high' },
      { sessionId: 'm1', configId: 'mode', value: 'auto-approve' },
    ]);
  });

  it('flattens grouped model, thinking, and mode select options at session start and in model parsing', async () => {
    const groupedConfigOptions = [
      {
        id: 'model',
        category: 'model',
        options: [
          {
            group: 'Coding',
            options: [{ value: 'devstral-2', name: 'Devstral 2' }],
          },
          {
            group: 'Fast',
            options: [{ value: 'devstral-small-2', name: 'Devstral Small 2' }],
          },
        ],
      },
      {
        id: 'thinking',
        category: 'thought_level',
        options: [
          {
            group: 'Reasoning',
            options: [{ value: 'low' }, { value: 'high' }],
          },
        ],
      },
      {
        id: 'mode',
        category: 'mode',
        options: [
          {
            group: 'Safety',
            options: [{ value: 'default' }, { value: 'plan' }],
          },
          {
            group: 'Autonomous',
            options: [{ value: 'auto-approve' }],
          },
        ],
      },
    ];
    expect(parseMistralModels({ configOptions: groupedConfigOptions })).toEqual([
      { value: 'devstral-2', label: 'Devstral 2', group: 'Mistral', efforts: ['low', 'high'] },
      { value: 'devstral-small-2', label: 'Devstral Small 2', group: 'Mistral', efforts: ['low', 'high'] },
    ]);

    const { child, requests } = fakeMistral({ sessionConfigOptions: groupedConfigOptions });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
      model: 'devstral-small-2',
      effort: 'high',
      permissionMode: 'plan',
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    expect(requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params)).toEqual([
      { sessionId: 'm1', configId: 'model', value: 'devstral-small-2' },
      { sessionId: 'm1', configId: 'thinking', value: 'high' },
      { sessionId: 'm1', configId: 'mode', value: 'plan' },
    ]);
  });

  it('sends session/cancel when stopping an active turn', async () => {
    let finishPrompt!: () => void;
    const { child, requests } = fakeMistral({
      onPrompt: (stdout, id) => {
        finishPrompt = () => stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
      },
    });
    const proc = new MistralAdapter(() => ({}), (() => child as unknown as ChildProcess) as never).spawn({
      cwd: '/w',
      binary: 'vibe-acp',
    } as never);
    proc.sendUserMessage('long task');
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/prompt')).toBe(true));
    proc.cancel();
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'session/cancel')).toBe(true));
    expect(requests.find((r) => r.method === 'session/cancel')?.params).toEqual({ sessionId: 'm1' });
    finishPrompt();
    proc.kill();
  });
});

describe('Mistral models and login', () => {
  it('parses configOptions models and thinking levels, falling back to availableModels', () => {
    expect(parseMistralModels({ configOptions })).toEqual([
      {
        value: 'devstral-2',
        label: 'Devstral 2',
        description: 'Flagship coding model',
        group: 'Mistral',
        efforts: ['low', 'medium', 'high'],
      },
      {
        value: 'devstral-small-2',
        label: 'Devstral Small 2',
        group: 'Mistral',
        efforts: ['low', 'medium', 'high'],
      },
    ]);
    expect(parseMistralModels({ models: { availableModels: [{ modelId: 'codestral-latest', name: 'Codestral' }] } })).toEqual([
      { value: 'codestral-latest', label: 'Codestral', group: 'Mistral' },
    ]);
    expect(parseMistralModels(null)).toEqual([]);
  });

  it('fetches models via vibe-acp initialize + session/new and registers a default fetcher', async () => {
    const { child, requests } = fakeMistral();
    const res = await fetchMistralModels(
      () => ({ TILLR_VIBE_ACP_BIN: '/bin/vibe-acp' }),
      (() => child as unknown as ChildProcess) as never,
      2_000,
    );
    expect(requests.map((r) => r.method)).toEqual(['initialize', 'session/new']);
    expect(res.agent).toBe('mistral');
    expect(res.models.map((m) => m.value)).toEqual(['devstral-2', 'devstral-small-2']);
    expect(typeof createDefaultModelFetchers().mistral).toBe('function');
  });

  it('detects login strictly from MISTRAL_API_KEY or ${VIBE_HOME || ~/.vibe}/.env existence', () => {
    const checked: string[] = [];
    const exists = (target: string) => {
      checked.push(target);
      return target === path.join('/fake-home', '.vibe', '.env') || target === path.join('/custom-vibe', '.env');
    };
    expect(detectMistralLogin({ MISTRAL_API_KEY: 'ms-key' }, '/no-home', exists)).toBe('logged-in');
    expect(checked).toHaveLength(0);
    expect(detectMistralLogin({ VIBE_HOME: '/custom-vibe' }, '/no-home', exists)).toBe('logged-in');
    expect(detectMistralLogin({}, '/fake-home', exists)).toBe('logged-in');
    expect(detectMistralLogin({}, '/no-home', exists)).toBe('logged-out');
    expect(detectMistralLogin({ VIBE_HOME: '/missing-vibe' }, '/fake-home', exists)).toBe('logged-out');
  });
});
