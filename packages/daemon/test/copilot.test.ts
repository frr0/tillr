import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { CopilotAdapter, resolveCopilotBinary } from '../src/adapters/copilotAdapter.js';
import { MANAGED_MCP_ENGINES } from '@tillr/shared';
import { AGENT_TYPES } from '../src/agents.js';

describe('CopilotAdapter', () => {
  it('is registered as an engine', () => {
    expect(AGENT_TYPES).toContain('copilot');
    expect(MANAGED_MCP_ENGINES).toContain('copilot');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('resolves the binary from env, PATH, then ~/.local/bin', () => {
    const prev = process.env.TILLR_COPILOT_BIN;
    delete process.env.TILLR_COPILOT_BIN;
    try {
      expect(resolveCopilotBinary('/a:/b', '/h', (f) => f === '/b/copilot')).toBe('copilot');
      expect(resolveCopilotBinary('/a', '/h', (f) => f === '/h/.local/bin/copilot')).toBe('/h/.local/bin/copilot');
      expect(resolveCopilotBinary('/a', '/h', () => false)).toBe('copilot');
      process.env.TILLR_COPILOT_BIN = '/opt/copilot';
      expect(resolveCopilotBinary('/a', '/h', () => false)).toBe('/opt/copilot');
    } finally {
      if (prev === undefined) delete process.env.TILLR_COPILOT_BIN;
      else process.env.TILLR_COPILOT_BIN = prev;
    }
  });

  it('keeps asking for permissions only when a policy is set', () => {
    expect(CopilotAdapter.acpArgs({ cwd: '/w' } as never)).toEqual(['--acp', '--allow-all']);
    expect(CopilotAdapter.acpArgs({ cwd: '/w', permissionPolicy: {} } as never)).toEqual(['--acp']);
  });

  it('labels ACP errors with copilot', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const spawnChild = vi.fn(() => child as unknown as ChildProcess);
    const proc = new CopilotAdapter(() => ({}), spawnChild as never).spawn({ cwd: '/w', binary: 'copilot' } as never);
    const events: Array<{ type: string; message?: string }> = [];
    proc.onEvent((ev) => events.push(ev as never));
    child.emit('error', new Error('boom'));
    expect(events).toContainEqual({ type: 'error', message: 'Failed to start copilot ACP: boom' });
    expect(spawnChild.mock.calls[0]?.[1]).toEqual(['--acp', '--allow-all']);
  });
});

describe('Copilot model listing', () => {
  it('parses availableModels deduped by modelId', async () => {
    const { parseCopilotModels } = await import('../src/models.js');
    expect(
      parseCopilotModels({
        models: {
          availableModels: [
            { modelId: 'a', name: 'A', description: 'd' },
            { modelId: 'a', name: 'dup' },
            { modelId: 'b' },
            {},
          ],
        },
      }),
    ).toEqual([
      { value: 'a', label: 'A', description: 'd', group: 'Copilot' },
      { value: 'b', label: 'b', group: 'Copilot' },
    ]);
    expect(parseCopilotModels(null)).toEqual([]);
  });

  it('runs initialize + session/new against a fake process and kills it', async () => {
    const { fetchCopilotModels } = await import('../src/models.js');
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const methods: string[] = [];
    child.stdin.on('data', (c: Buffer) => {
      for (const l of c.toString().split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        methods.push(m.method);
        const result = m.id === 1 ? {} : { models: { availableModels: [{ modelId: 'x', name: 'X' }] } };
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
      }
    });
    const res = await fetchCopilotModels(() => ({}), (() => child) as never);
    expect(methods).toEqual(['initialize', 'session/new']);
    expect(res.models).toEqual([{ value: 'x', label: 'X', group: 'Copilot' }]);
    expect(child.kill).toHaveBeenCalled();
  });

  it('rejects on a JSON-RPC error so the failure is not cached as a model list', async () => {
    const { fetchCopilotModels } = await import('../src/models.js');
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(() => {
        throw new Error('already dead');
      }),
    });
    child.stdin.on('data', (c: Buffer) => {
      const m = JSON.parse(c.toString().split('\n')[0]);
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'auth' } }) + '\n');
    });
    await expect(fetchCopilotModels(() => ({}), (() => child) as never)).rejects.toThrow(/not signed in/);
  });

  it('passes managed MCP servers to session/new without tillr MCP and skips thought_level', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const sent: Array<{ id: number; method: string; params: Record<string, any> }> = [];
    child.stdin.on('data', (c: Buffer) => {
      for (const l of c.toString().split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        sent.push(m);
        const result =
          m.method === 'session/new'
            ? { sessionId: 's1', configOptions: [{ id: 'thought_level', options: [{ value: 'high' }] }] }
            : m.method === 'session/prompt'
              ? { stopReason: 'end_turn' }
              : {};
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
      }
    });
    const proc = new CopilotAdapter(() => ({}), (() => child) as never).spawn({
      cwd: '/w',
      binary: 'copilot',
      effort: 'high',
      managedMcp: { svc: { type: 'http', url: 'http://x/mcp' } },
    } as never);
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(sent.some((m) => m.method === 'session/prompt')).toBe(true));
    expect(sent.find((m) => m.method === 'session/new')?.params.mcpServers).toEqual([
      { type: 'http', name: 'svc', url: 'http://x/mcp', headers: [] },
    ]);
    expect(sent.some((m) => m.method === 'session/set_config_option')).toBe(false);
  });

  it('falls back to rejecting on spawn error', async () => {
    const { fetchCopilotModels } = await import('../src/models.js');
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
    const p = fetchCopilotModels(() => ({}), (() => child) as never);
    child.emit('error', new Error('ENOENT'));
    await expect(p).rejects.toThrow('ENOENT');
  });
});
