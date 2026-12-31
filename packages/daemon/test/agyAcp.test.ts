import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions as NodeSpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { StreamEventPayload } from '@tillr/shared';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { spawnAcpProcess } from '../src/adapters/acpProcess.js';
import type { SpawnOptions } from '../src/adapters/types.js';
import { evaluate } from '../src/permissions/engine.js';
import { SessionGrants } from '../src/permissions/grants.js';
import { normalizeAcpCall } from '../src/permissions/normalizeAcp.js';

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: RpcMessage[] = [];
  readonly kill = vi.fn(() => true);
  private promptId: number | string | undefined;

  cancelNotifications = 0;

  constructor(
    private readonly holdPrompt = false,
    private readonly omitXhigh = false,
    private readonly failMethod?: string,
    private readonly permissionToolCall: Record<string, unknown> = {
      kind: 'edit',
      locations: [{ path: '/workspace/file.txt' }],
      rawInput: {},
    },
  ) {
    super();
    let input = '';
    this.stdin.on('data', (chunk: Buffer) => {
      input += chunk.toString();
      const lines = input.split('\n');
      input = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        const message = JSON.parse(line) as RpcMessage;
        this.sent.push(message);
        this.onRequest(message);
      }
    });
  }

  onRequest(message: RpcMessage) {
    if (message.id === 501 && !message.method) {
      if (!this.holdPrompt && this.promptId !== undefined) {
        this.reply(this.promptId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 3, thoughtTokens: 1, totalTokens: 13 } });
      }
      return;
    }
    if (message.method === 'session/cancel' && message.id === undefined) {
      this.cancelNotifications++;
      if (this.promptId !== undefined) this.reply(this.promptId, { stopReason: 'cancelled' });
      return;
    }
    if (message.id === undefined || !message.method) return;
    if (message.method === this.failMethod) {
      this.replyError(message.id, `${message.method} failed`);
      return;
    }
    if (message.method === 'initialize') {
      this.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    } else if (message.method === 'session/new') {
      this.reply(message.id, {
        sessionId: 'acp_new',
        models: { availableModels: [{ modelId: 'gemini-helium' }] },
        configOptions: [
          { id: 'model', options: [{ value: 'gemini-2.5-pro' }] },
          { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, ...(this.omitXhigh ? [] : [{ value: 'xhigh' }])] },
        ],
      });
    } else if (message.method === 'session/load') {
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_existing', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old replay' } } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_existing', update: { sessionUpdate: 'tool_call', toolCallId: 'old-tool', name: 'old_tool', args: {} } } })}\n`);
      this.reply(message.id, {
        sessionId: 'acp_existing',
        models: { availableModels: [{ modelId: 'gemini-helium' }] },
        configOptions: [
          { id: 'model', options: [{ value: 'gemini-2.5-pro' }] },
          { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, ...(this.omitXhigh ? [] : [{ value: 'xhigh' }])] },
        ],
      });
    } else if (message.method === 'session/set_model' || message.method === 'session/set_config_option') {
      this.reply(message.id, {});
    } else if (message.method === 'session/prompt') {
      this.promptId = message.id;
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', name: 'helm_status', args: { namespace: 'dev' }, status: 'in_progress' } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', name: 'helm_status', args: { namespace: 'dev' }, status: 'completed', rawOutput: 'ready' } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'session/request_permission', params: { sessionId: 'acp_new', toolCall: { toolCallId: 'tool-1', ...this.permissionToolCall }, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }, { optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })}\n`);
    }
  }

  reply(id: number | string, result: unknown) {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  replyError(id: number | string, message: string) {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -1, message } }) + '\n');
  }

  exit(code: number | null, signal: NodeJS.Signals | null) {
    this.emit('close', code, signal);
  }
}

const tillrMcp = { sessionId: 'shell-session', url: 'http://127.0.0.1:4123/mcp', token: 'secret' };

function start(
  opts: Partial<SpawnOptions> = {},
  holdPrompt = false,
  omitXhigh = false,
  failMethod?: string,
  permissionToolCall?: Record<string, unknown>,
) {
  const child = new FakeChild(holdPrompt, omitXhigh, failMethod, permissionToolCall);
  const spawnChild = vi.fn((_binary: string, _args: string[], _options: NodeSpawnOptions) => child);
  const adapter = new AgyAdapter(
    () => ({ PATH: '/bin' }),
    spawnChild as unknown as typeof import('node:child_process').spawn,
  );
  const proc = adapter.spawn({ cwd: '/workspace', binary: '/usr/bin/agy', ...opts });
  const events: StreamEventPayload[] = [];
  proc.onEvent((event) => events.push(event));
  return { child, events, proc, spawnChild };
}

function waitForTurn(events: StreamEventPayload[], startIndex = 0) {
  return new Promise<StreamEventPayload[]>((resolve) => {
    const timer = setInterval(() => {
      const completeIndex = events.findIndex((event, index) => index >= startIndex && event.type === 'turn_complete');
      if (completeIndex >= 0) {
        clearInterval(timer);
        resolve(events.slice(0, completeIndex + 1));
      }
    }, 1);
  });
}

function waitForCondition(predicate: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 1500) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 1);
  });
}

describe('agy ACP process', () => {
  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('normalizes ACP permission calls to equivalent Claude tool calls', () => {
    expect(normalizeAcpCall({
      kind: 'execute',
      rawInput: { command: 'echo hello && curl https://example.com' },
    }, '/workspace', '/home/test')).toMatchObject({
      tool: 'Bash',
      kind: 'exec',
      commands: ['echo hello', 'curl https://example.com'],
      hosts: ['example.com'],
    });
    expect(normalizeAcpCall({
      kind: 'edit',
      locations: [{ path: 'src/file.ts' }],
    }, '/workspace', '/home/test')).toMatchObject({
      tool: 'Write',
      kind: 'write',
      paths: ['/workspace/src/file.ts'],
    });
    expect(normalizeAcpCall({
      kind: 'other',
      locations: [{ path: '/workspace/.env.local' }],
      rawInput: { path: '/workspace/private.txt' },
    }, '/workspace', '/home/test')).toMatchObject({
      kind: 'other',
      paths: ['/workspace/.env.local', '/workspace/private.txt'],
    });
  });

  it('keeps the existing stream-json arguments when helm MCP is not requested', () => {
    expect(new AgyAdapter().buildArgs({ cwd: '/workspace' })).toEqual([
      '--sandbox', '--dangerously-skip-permissions', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--print=',
    ]);
  });

  it('spawns agy acp without skipping permissions only when a policy is set', () => {
    expect(AgyAdapter.acpArgs({ cwd: '/w', permissionPolicy: { preset: 'standard' } })).toEqual(['acp', '--sandbox']);
    expect(AgyAdapter.acpArgs({ cwd: '/w' })).toEqual(['acp', '--sandbox', '--dangerously-skip-permissions']);
  });

  it('denies an unknown-kind ACP call touching .env', () => {
    const call = normalizeAcpCall({ kind: 'other', locations: [{ path: '/workspace/.env' }] }, '/workspace', '/home/test');
    const decision = evaluate({ preset: 'bypass' }, call, { workspace: '/workspace', home: '/home/test' }, new SessionGrants());
    expect(decision.effect).toBe('deny');
  });

  it('adds plan mode to print args for strict policy and plan permission mode', () => {
    const adapter = new AgyAdapter();
    const strictArgs = adapter.buildArgs({ cwd: '/workspace', permissionPolicy: { preset: 'strict' } });
    const planArgs = adapter.buildArgs({ cwd: '/workspace', permissionMode: 'plan' });
    expect(strictArgs.slice(0, 3)).toEqual(['--sandbox', '--dangerously-skip-permissions', '--input-format']);
    expect(strictArgs.slice(strictArgs.indexOf('--mode'), strictArgs.indexOf('--mode') + 2)).toEqual(['--mode', 'plan']);
    expect(planArgs.slice(planArgs.indexOf('--mode'), planArgs.indexOf('--mode') + 2)).toEqual(['--mode', 'plan']);
    expect(adapter.buildArgs({ cwd: '/workspace', permissionPolicy: { preset: 'standard' } })).not.toContain('--mode');
  });

  it('initializes with helm MCP, maps turn events, applies model/effort, and auto-allows permissions', async () => {
    const { child, events, proc, spawnChild } = start({ tillrMcp, model: 'gemini-2.5-pro', effort: 'high' });
    expect(spawnChild).toHaveBeenCalledWith(
      '/usr/bin/agy',
      ['acp', '--sandbox', '--dangerously-skip-permissions'],
      expect.objectContaining({ cwd: '/workspace', stdio: ['pipe', 'pipe', 'pipe'] }),
    );

    const turn = waitForTurn(events);
    proc.sendUserMessage('Check the helm release');
    const emitted = await turn;
    const newSession = child.sent.find((message) => message.method === 'session/new');
    expect(newSession?.params).toMatchObject({
      cwd: '/workspace',
      mcpServers: [{
        type: 'http',
        name: 'tillr',
        url: tillrMcp.url,
        headers: [{ name: 'Authorization', value: 'Bearer secret' }],
      }],
    });
    expect(child.sent.find((message) => message.method === 'session/set_model')?.params).toMatchObject({
      sessionId: 'acp_new',
      modelId: 'gemini-2.5-pro',
    });
    expect(child.sent.find((message) => message.method === 'session/set_config_option')?.params).toMatchObject({
      sessionId: 'acp_new',
      configId: 'thought_level',
      value: 'high',
    });
    expect(child.sent.find((message) => message.id === 501)).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    expect(emitted).toEqual(expect.arrayContaining([
      { type: 'session_started', sessionId: 'acp_new', conversationId: 'acp_new' },
      { type: 'status_change', status: 'running' },
      { type: 'text_delta', text: 'hello' },
      { type: 'tool_use', id: 'tool-1', name: 'helm_status', input: { namespace: 'dev' } },
      { type: 'tool_result', id: 'tool-1', output: 'ready' },
      { type: 'turn_complete', conversationId: 'acp_new', costUsd: undefined, usage: '13 in | 2 out' },
    ]));
  });

  it('denies edits to .env files under the permission policy', async () => {
    const { child, events, proc } = start(
      { tillrMcp, permissionPolicy: { preset: 'standard' } },
      false,
      false,
      undefined,
      { kind: 'edit', locations: [{ path: '/workspace/.env.local' }], rawInput: {} },
    );
    const turn = waitForTurn(events);
    proc.sendUserMessage('edit configuration');
    await turn;
    expect(child.sent.find((message) => message.id === 501)).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'deny' } },
    });
  });

  it('allows an in-workspace edit under the standard permission policy', async () => {
    const { child, events, proc } = start({ tillrMcp, permissionPolicy: { preset: 'standard' } });
    const turn = waitForTurn(events);
    proc.sendUserMessage('edit source');
    await turn;
    expect(child.sent.find((message) => message.id === 501)).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
  });

  it('rejects execute requests when strict policy evaluation asks for approval', async () => {
    const { child, events, proc } = start(
      { tillrMcp, permissionPolicy: { preset: 'strict' } },
      false,
      false,
      undefined,
      { kind: 'execute', rawInput: { command: 'echo hello' } },
    );
    const turn = waitForTurn(events);
    proc.sendUserMessage('run command');
    await turn;
    expect(child.sent.find((message) => message.id === 501)).toMatchObject({
      result: { outcome: { outcome: 'selected', optionId: 'deny' } },
    });
  });

  it('appends managed MCP servers to session/new, but not in safe mode', async () => {
    const managedMcp = { pw: { type: 'stdio' as const, command: 'npx', env: { K: 'v' } } };
    for (const safeMode of [false, true]) {
      const { child, events, proc } = start({ tillrMcp, managedMcp, safeMode });
      const turn = waitForTurn(events);
      proc.sendUserMessage('hi');
      await turn;
      const names = ((child.sent.find((m) => m.method === 'session/new')?.params as { mcpServers: { name: string }[] }).mcpServers).map((m) => m.name);
      expect(names).toEqual(safeMode ? ['tillr'] : ['pw', 'tillr']);
    }
  });

  it('loads a saved ACP session and reattaches helm MCP when resuming', async () => {
    const { child, events, proc } = start({ conversationId: 'acp_existing', tillrMcp });
    const turn = waitForTurn(events);
    proc.sendUserMessage('continue');
    await turn;
    expect(child.sent.find((message) => message.method === 'session/load')?.params).toMatchObject({
      sessionId: 'acp_existing',
      cwd: '/workspace',
      mcpServers: [{ name: 'tillr', url: tillrMcp.url }],
    });
    expect(child.sent.some((message) => message.method === 'session/new')).toBe(false);
    expect(events.find((event) => event.type === 'session_started')).toMatchObject({
      sessionId: 'acp_existing',
      conversationId: 'acp_existing',
    });
    expect(events).not.toContainEqual({ type: 'text_delta', text: 'old replay' });
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'old-tool' }));
  });

  it('uses only advertised model and lowercase effort option values', async () => {
    const supported = start({ tillrMcp, model: 'gemini-helium', effort: 'max' });
    const supportedTurn = waitForTurn(supported.events);
    supported.proc.sendUserMessage('continue');
    await supportedTurn;
    expect(supported.child.sent.find((message) => message.method === 'session/set_model')?.params).toMatchObject({
      modelId: 'gemini-helium',
    });
    expect(supported.child.sent.find((message) => message.method === 'session/set_config_option')?.params).toMatchObject({
      configId: 'thought_level',
      value: 'xhigh',
    });

    const unsupported = start({ tillrMcp, model: 'gemini-missing', effort: 'max' }, false, true);
    const unsupportedTurn = waitForTurn(unsupported.events);
    unsupported.proc.sendUserMessage('continue');
    await unsupportedTurn;
    expect(unsupported.child.sent.some((message) => message.method === 'session/set_model')).toBe(false);
    expect(unsupported.child.sent.some((message) => message.method === 'session/set_config_option')).toBe(false);
  });

  it('delivers synchronous spawn failures to listeners attached after spawn returns', async () => {
    const spawnChild = vi.fn(() => {
      throw new Error('spawn denied');
    });
    const proc = new AgyAdapter(
      () => ({ PATH: '/bin' }),
      spawnChild as unknown as typeof import('node:child_process').spawn,
    ).spawn({ cwd: '/workspace', tillrMcp });
    const events: StreamEventPayload[] = [];
    const exits: Array<[number | null, NodeJS.Signals | null, boolean | undefined]> = [];
    proc.onEvent((event) => events.push(event));
    proc.onExit((...args) => exits.push(args));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toContainEqual({ type: 'error', message: 'Failed to start agy ACP: spawn denied' });
    expect(exits).toEqual([[null, null, true]]);
  });

  it('reports startup RPC failures and terminates the child', async () => {
    const { child, events } = start({ tillrMcp }, false, false, 'session/new');
    await waitForCondition(() => events.some((event) => event.type === 'error'));
    expect(events).toContainEqual({ type: 'error', message: 'session/new failed' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('completes a turn with an error when the prompt RPC fails', async () => {
    const { events, proc } = start({ tillrMcp }, false, false, 'session/prompt');
    const turn = waitForTurn(events);
    proc.sendUserMessage('fail this prompt');
    const emitted = await turn;
    expect(emitted).toContainEqual({ type: 'error', message: 'session/prompt failed' });
    expect(emitted.some((event) => event.type === 'turn_complete')).toBe(true);
  });

  it('rejects a prompt immediately after ACP stdin has closed', async () => {
    const { child, events, proc } = start({ tillrMcp });
    await waitForCondition(() => events.some((event) => event.type === 'session_started'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.stdin.end();
    const turn = waitForTurn(events);
    proc.sendUserMessage('stdin is closed');
    const emitted = await turn;
    expect(emitted.some((event) => event.type === 'error')).toBe(true);
  });

  it('reports unexpected non-zero exits but not signal-only exits as synthetic errors', async () => {
    const failed = start({ tillrMcp });
    const failedExit = new Promise<[number | null, NodeJS.Signals | null, boolean | undefined]>((resolve) => {
      failed.proc.onExit((...args) => resolve(args));
    });
    failed.child.exit(2, null);
    expect(await failedExit).toEqual([2, null, true]);
    expect(failed.events).toContainEqual({ type: 'error', message: 'agy ACP exited with code 2' });

    const signalled = start({ tillrMcp });
    const signalExit = new Promise<[number | null, NodeJS.Signals | null, boolean | undefined]>((resolve) => {
      signalled.proc.onExit((...args) => resolve(args));
    });
    signalled.child.exit(null, 'SIGTERM');
    expect(await signalExit).toEqual([null, 'SIGTERM', false]);
    expect(signalled.events.some((event) => event.type === 'error')).toBe(false);
  });

  it('emits reused tool call IDs again on later turns', async () => {
    const { events, proc } = start({ tillrMcp });
    const firstTurn = waitForTurn(events);
    proc.sendUserMessage('first turn');
    await firstTurn;
    const secondTurnStart = events.length;
    const secondTurn = waitForTurn(events, secondTurnStart);
    proc.sendUserMessage('second turn');
    const emitted = await secondTurn;
    expect(events.filter((event) => event.type === 'tool_use' && event.id === 'tool-1')).toHaveLength(2);
    expect(events.filter((event) => event.type === 'tool_result' && event.id === 'tool-1')).toHaveLength(2);
    expect(emitted.some((event) => event.type === 'tool_use' && event.id === 'tool-1')).toBe(true);
  });

  it('cancels the active ACP turn and kills its child process', async () => {
    const { child, events, proc } = start({ tillrMcp }, true);
    proc.sendUserMessage('wait');
    while (!events.some((event) => event.type === 'status_change' && event.status === 'running')) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    proc.cancel();
    while (child.cancelNotifications === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const cancel = child.sent.find((message) => message.method === 'session/cancel');
    expect(cancel).toBeDefined();
    expect(cancel).not.toHaveProperty('id');
    expect(child.cancelNotifications).toBe(1);
    proc.kill();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('passes TILLR_HOOK_URL and TILLR_HOOK_TOKEN when hookUrl is configured and invokes ensureHooks', async () => {
    const ensureHooks = vi.fn();
    const child = new FakeChild();
    const spawnChild = vi.fn((_binary: string, _args: string[], _options: NodeSpawnOptions) => child);
    const adapter = new AgyAdapter(
      () => ({ PATH: '/bin' }),
      spawnChild as unknown as typeof import('node:child_process').spawn,
      ensureHooks,
    );
    const proc = adapter.spawn({
      cwd: '/workspace',
      binary: '/usr/bin/agy',
      tillrMcp: { ...tillrMcp, hookUrl: 'http://127.0.0.1:4123/hooks/agy-pre-tool-use' },
    });
    expect(ensureHooks).toHaveBeenCalledTimes(1);
    const spawnOpts = spawnChild.mock.calls[0][2] as { env?: Record<string, string | undefined> };
    expect(spawnOpts.env?.TILLR_HOOK_URL).toBe('http://127.0.0.1:4123/hooks/agy-pre-tool-use');
    expect(spawnOpts.env?.TILLR_HOOK_TOKEN).toBe('secret');
    // Memoized per adapter instance: second spawn does not call ensureHooks again.
    const proc2 = adapter.spawn({
      cwd: '/workspace',
      binary: '/usr/bin/agy',
      tillrMcp: { ...tillrMcp, hookUrl: 'http://127.0.0.1:4123/hooks/agy-pre-tool-use' },
    });
    expect(ensureHooks).toHaveBeenCalledTimes(1);
    proc.kill();
    proc2.kill();
  });

  it('unwraps answered ask_question hook denials without isError while keeping real errors', async () => {
    const { child, events, proc } = start({ tillrMcp }, true);
    proc.sendUserMessage('ask');
    await waitForCondition(() => events.some((event) => event.type === 'status_change' && event.status === 'running'));
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'q-ok',
          name: 'ask_question',
          status: 'failed',
          rawOutput: 'tool call denied by pre-tool hook: Answered via tillr (the user already answered via interactive UI; proceed using these answers without repeating the question):\n- DB?: pg',
        },
      },
    })}\n`);
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'q-fail',
          name: 'ask_question',
          status: 'failed',
          rawOutput: 'network timeout',
        },
      },
    })}\n`);
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'q-mid',
          name: 'ask_question',
          status: 'failed',
          rawOutput: 'error: something failed after Answered via tillr',
        },
      },
    })}\n`);
    await waitForCondition(
      () =>
        events.some((e) => e.type === 'tool_result' && e.id === 'q-ok') &&
        events.some((e) => e.type === 'tool_result' && e.id === 'q-fail') &&
        events.some((e) => e.type === 'tool_result' && e.id === 'q-mid'),
    );
    const okRes = events.find((e) => e.type === 'tool_result' && e.id === 'q-ok');
    expect(okRes).toBeDefined();
    expect(okRes).not.toHaveProperty('isError');
    expect((okRes as { output: string }).output).toMatch(/^Answered via tillr/);
    expect((okRes as { output: string }).output).not.toContain('tool call denied by pre-tool hook:');
    const failRes = events.find((e) => e.type === 'tool_result' && e.id === 'q-fail');
    expect(failRes).toMatchObject({ isError: true, output: 'network timeout' });
    const midRes = events.find((e) => e.type === 'tool_result' && e.id === 'q-mid');
    expect(midRes).toMatchObject({ isError: true, output: 'error: something failed after Answered via tillr' });
    proc.kill();
  });

  it('tracks agy invoke_subagent via subagents_updated and clears on cancel and close', async () => {
    const { child, events, proc } = start({ tillrMcp }, true);
    proc.sendUserMessage('spawn helper');
    await waitForCondition(() => events.some((event) => event.type === 'status_change' && event.status === 'running'));

    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-1',
          name: 'invoke_subagent',
          rawInput: { Role: 'Code Reviewer', TypeName: 'research', Model: 'flash' },
          status: 'in_progress',
        },
      },
    })}\n`);
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'sub-1',
          name: 'invoke_subagent',
          status: 'completed',
        },
      },
    })}\n`);

    await waitForCondition(() =>
      events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'sub-1' && s.status === 'running')),
    );
    const runningEv = events.find((e) => e.type === 'subagents_updated' && e.subagents.length > 0);
    expect(runningEv).toMatchObject({
      type: 'subagents_updated',
      subagents: [{ id: 'sub-1', name: 'Code Reviewer', kind: 'subagent', engine: 'agy', status: 'running' }],
    });

    // Prompt completion finalizes subagent to done before turn_complete.
    const promptReq = child.sent.find((m) => m.method === 'session/prompt');
    child.reply(promptReq!.id!, { stopReason: 'end_turn' });
    await waitForTurn(events);
    const doneIdx = events.findIndex((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'sub-1' && s.status === 'done'));
    const turnCompleteIdx = events.findIndex((e) => e.type === 'turn_complete');
    expect(doneIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeLessThan(turnCompleteIdx);

    // Cancel clears tracked entries.
    proc.sendUserMessage('cancel me');
    await waitForCondition(() => events.filter((e) => e.type === 'status_change').length >= 2);
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-2',
          name: 'invoke_subagent',
          rawInput: { Role: 'Cancelled' },
          status: 'in_progress',
        },
      },
    })}\n`);
    await waitForCondition(() =>
      events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'sub-2' && s.status === 'running')),
    );
    proc.cancel();
    await waitForCondition(() => {
      const last = [...events].reverse().find((e) => e.type === 'subagents_updated');
      return last?.type === 'subagents_updated' && last.subagents.length === 0;
    });

    // Close also clears tracked entries.
    proc.sendUserMessage('close me');
    await waitForCondition(() => events.filter((e) => e.type === 'status_change').length >= 3);
    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-3',
          name: 'invoke_subagent',
          rawInput: { Role: 'Closing' },
          status: 'in_progress',
        },
      },
    })}\n`);
    await waitForCondition(() =>
      events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'sub-3' && s.status === 'running')),
    );
    child.exit(0, null);
    await waitForCondition(() => {
      const last = [...events].reverse().find((e) => e.type === 'subagents_updated');
      return last?.type === 'subagents_updated' && last.subagents.length === 0;
    });
  });

  it('tracks synchronous subagent tool calls for non-agy ACP engines', async () => {
    const child = new FakeChild(true);
    const spawnChild = vi.fn((_binary: string, _args: string[], _options: NodeSpawnOptions) => child);
    const proc = spawnAcpProcess(
      '/usr/bin/copilot',
      { cwd: '/workspace', binary: '/usr/bin/copilot' },
      ['--acp'],
      () => ({ PATH: '/bin' }),
      spawnChild as unknown as typeof import('node:child_process').spawn,
      { label: 'copilot', toolIdPrefix: 'copilot-acp-tool-', applyEffort: false },
    );
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('delegate');
    await waitForCondition(() => events.some((e) => e.type === 'status_change' && e.status === 'running'));

    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'deleg-1',
          name: 'delegate_task',
          rawInput: { description: 'Audit deps' },
          status: 'in_progress',
        },
      },
    })}\n`);
    await waitForCondition(() =>
      events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'deleg-1' && s.status === 'running')),
    );
    expect(events.find((e) => e.type === 'subagents_updated')).toMatchObject({
      type: 'subagents_updated',
      subagents: [{ id: 'deleg-1', name: 'Audit deps', kind: 'subagent', engine: 'copilot', status: 'running' }],
    });

    child.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp_new',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'deleg-1',
          name: 'delegate_task',
          status: 'completed',
          rawOutput: 'all good',
        },
      },
    })}\n`);
    await waitForCondition(() =>
      events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'deleg-1' && s.status === 'done')),
    );

    proc.kill();
    await waitForCondition(() => {
      const last = [...events].reverse().find((e) => e.type === 'subagents_updated');
      return last?.type === 'subagents_updated' && last.subagents.length === 0;
    });
  });

  it('preserves sessionId across cancel() so subsequent turns still bind parent transcript subagents', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-acp-cancel-'));
    try {
      const child = new FakeChild(true);
      const spawnChild = vi.fn((_binary: string, _args: string[], _options: NodeSpawnOptions) => child);
      const adapter = new AgyAdapter(
        () => ({ PATH: '/bin', HOME: tmpHome }),
        spawnChild as unknown as typeof import('node:child_process').spawn,
      );
      const proc = adapter.spawn({ cwd: '/workspace', binary: '/usr/bin/agy', tillrMcp });
      const events: StreamEventPayload[] = [];
      proc.onEvent((e) => events.push(e));

      // First turn, then cancel.
      proc.sendUserMessage('first');
      await waitForCondition(() => events.some((e) => e.type === 'status_change' && e.status === 'running'));
      proc.cancel();

      // Second turn after cancel: invoke_subagent should bind via parent transcript.
      const pLog = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'acp_new', '.system_generated', 'logs', 'transcript.jsonl');
      const cLog = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'post-cancel-child', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(pLog), { recursive: true });
      fs.writeFileSync(pLog, '', 'utf8');

      proc.sendUserMessage('second');
      await waitForCondition(() => events.filter((e) => e.type === 'status_change').length >= 2);
      child.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp_new',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'sub-post',
            name: 'invoke_subagent',
            rawInput: { Role: 'AfterCancel' },
            status: 'in_progress',
          },
        },
      })}\n`);
      await waitForCondition(() =>
        events.some((e) => e.type === 'subagents_updated' && e.subagents.some((s) => s.id === 'sub-post' && s.status === 'running')),
      );

      fs.appendFileSync(pLog, `${JSON.stringify({ type: 'GENERIC', content: 'Created the following subagent: {"conversationId": "post-cancel-child"}' })}\n`);
      fs.mkdirSync(path.dirname(cLog), { recursive: true });
      fs.writeFileSync(cLog, `${JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"ok.ts"' } }] })}\n`);

      await waitForCondition(() =>
        events.some((e) =>
          e.type === 'subagents_updated' &&
          e.subagents.some((s) => s.id === 'sub-post' && s.toolCount === 1 && s.activity === 'read_file: ok.ts'),
        ),
      );

      proc.kill();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
