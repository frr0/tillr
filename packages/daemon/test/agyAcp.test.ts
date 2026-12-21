import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions as NodeSpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { StreamEventPayload } from '@shellgui/shared';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import type { SpawnOptions } from '../src/adapters/types.js';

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

  constructor(private readonly holdPrompt = false) {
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
    if (message.id === undefined || !message.method) return;
    if (message.method === 'initialize') {
      this.reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    } else if (message.method === 'session/new') {
      this.reply(message.id, { sessionId: 'acp_new', models: { availableModels: [] } });
    } else if (message.method === 'session/load') {
      this.reply(message.id, { sessionId: 'acp_existing', models: { availableModels: [] } });
    } else if (message.method === 'session/set_model' || message.method === 'session/set_config_option') {
      this.reply(message.id, {});
    } else if (message.method === 'session/prompt') {
      this.promptId = message.id;
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', name: 'helm_status', args: { namespace: 'dev' }, status: 'in_progress' } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_new', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', name: 'helm_status', args: { namespace: 'dev' }, status: 'completed', rawOutput: 'ready' } } })}\n`);
      this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'session/request_permission', params: { sessionId: 'acp_new', toolCall: { toolCallId: 'tool-1' }, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }, { optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })}\n`);
    } else if (message.method === 'session/cancel') {
      this.reply(message.id, {});
      if (this.promptId !== undefined) this.reply(this.promptId, { stopReason: 'cancelled' });
    }
  }

  reply(id: number | string, result: unknown) {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }
}

const helmMcp = { sessionId: 'shell-session', url: 'http://127.0.0.1:4123/mcp', token: 'secret' };

function start(opts: Partial<SpawnOptions> = {}, holdPrompt = false) {
  const child = new FakeChild(holdPrompt);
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

function waitForTurn(events: StreamEventPayload[]) {
  return new Promise<StreamEventPayload[]>((resolve) => {
    const timer = setInterval(() => {
      const completeIndex = events.findIndex((event) => event.type === 'turn_complete');
      if (completeIndex >= 0) {
        clearInterval(timer);
        resolve(events.slice(0, completeIndex + 1));
      }
    }, 1);
  });
}

describe('agy ACP process', () => {
  it('keeps the existing stream-json arguments when helm MCP is not requested', () => {
    expect(new AgyAdapter().buildArgs({ cwd: '/workspace' })).toEqual([
      '--sandbox', '--dangerously-skip-permissions', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--print=',
    ]);
  });

  it('initializes with helm MCP, maps turn events, applies model/effort, and auto-allows permissions', async () => {
    const { child, events, proc, spawnChild } = start({ helmMcp, model: 'gemini-2.5-pro', effort: 'high' });
    expect(spawnChild).toHaveBeenCalledWith(
      '/usr/bin/agy',
      ['--sandbox', '--dangerously-skip-permissions'],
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
        name: 'helm',
        url: helmMcp.url,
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
      value: 'High',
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

  it('loads a saved ACP session and reattaches helm MCP when resuming', async () => {
    const { child, events, proc } = start({ conversationId: 'acp_existing', helmMcp });
    const turn = waitForTurn(events);
    proc.sendUserMessage('continue');
    await turn;
    expect(child.sent.find((message) => message.method === 'session/load')?.params).toMatchObject({
      sessionId: 'acp_existing',
      cwd: '/workspace',
      mcpServers: [{ name: 'helm', url: helmMcp.url }],
    });
    expect(child.sent.some((message) => message.method === 'session/new')).toBe(false);
    expect(events.find((event) => event.type === 'session_started')).toMatchObject({
      sessionId: 'acp_existing',
      conversationId: 'acp_existing',
    });
  });

  it('cancels the active ACP turn and kills its child process', async () => {
    const { child, events, proc } = start({ helmMcp }, true);
    proc.sendUserMessage('wait');
    while (!events.some((event) => event.type === 'status_change' && event.status === 'running')) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    proc.cancel();
    while (!child.sent.some((message) => message.method === 'session/cancel')) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(child.sent.some((message) => message.method === 'session/cancel')).toBe(true);
    proc.kill();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
