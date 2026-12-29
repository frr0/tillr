import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import { CodexAdapter } from '../src/adapters/codexAdapter.js';
import { isAgentType } from '../src/agents.js';
import { CODEX_CURATED_MODELS, ModelService } from '../src/models.js';
import { listCodexConversations, readCodexConversation } from '../src/history/codexHistory.js';
import { isValidConversationId } from '../src/history/agyHistory.js';
import { listExtensions, toggleExtension } from '../src/extensions.js';

let tmp: string;
let fake: string;

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const out = (o) => console.log(JSON.stringify(o));

if (prompt === 'AUTH_FAIL') {
  console.error('401 Unauthorized: invalid_api_key');
  process.exit(1);
} else if (prompt === 'SUB_FAIL') {
  console.error('Error: insufficient_quota or missing subscription');
  process.exit(1);
} else if (prompt === 'TURN_FAIL') {
  out({ type: 'thread.started', thread_id: 'thr_fail_1' });
  out({ type: 'turn.failed', error: { message: 'Model overloaded' } });
  process.exit(1);
} else if (prompt === 'SLEEP') {
  out({ type: 'thread.started', thread_id: 'thr_sleep_1' });
  process.on('SIGINT', () => process.exit(130));
  setInterval(() => {}, 1000);
} else {
  const isResume = argv[1] === 'resume';
  const tid = isResume ? argv[argv.length - 2] : 'thr_fake_123';
  out({ type: 'thread.started', thread_id: tid });
  out({ type: 'item.started', item: { id: 'r1', type: 'reasoning', text: 'Plan: ' } });
  out({ type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: 'Plan: inspect files' } });
  out({ type: 'item.started', item: { id: 'cmd1', type: 'command_execution', command: 'ls -la', status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'ls -la', aggregated_output: 'a.txt\\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.started', item: { id: 'cmd2', type: 'command_execution', command: 'false', status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'cmd2', type: 'command_execution', command: 'false', aggregated_output: 'boom', exit_code: 1, status: 'failed' } });
  out({ type: 'item.started', item: { id: 'mcp1', type: 'mcp_tool_call', server: 'ctx', tool: 'search', arguments: { q: 'hi' } } });
  out({ type: 'item.completed', item: { id: 'mcp1', type: 'mcp_tool_call', server: 'ctx', tool: 'search', result: { content: 'found' }, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'fc1', type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'completed' } });
  out({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: 'Hello ' } });
  out({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Hello world' } });
  out({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: JSON.stringify({ argv, prompt, apiKey: process.env.OPENAI_API_KEY ?? null, tillrToken: process.env.TILLR_MCP_TOKEN ?? null, managedKey: process.env.MANAGED_KEY ?? null, hdr0: process.env.TILLR_MCP_HDR_0 ?? null }) } });
  out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 50 } });
}
`;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-'));
  fake = path.join(tmp, 'codex');
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function start(
  opts: {
    model?: string;
    conversationId?: string;
    permissionMode?: 'auto' | 'bypassPermissions' | 'plan';
    tillrMcp?: { sessionId: string; url: string; token: string };
    managedMcp?: Record<string, import('@tillr/shared').ManagedMcpServer>;
    safeMode?: boolean;
  } = {},
  getEnv?: () => Record<string, string | undefined>,
) {
  const proc = new CodexAdapter(getEnv).spawn({ cwd: tmp, binary: fake, ...opts });
  const events: StreamEventPayload[] = [];
  const exits: Array<[number | null, NodeJS.Signals | null, boolean | undefined]> = [];
  proc.onEvent((e) => events.push(e));
  proc.onExit((code, signal, syntheticError) => exits.push([code, signal, syntheticError]));
  const waitFor = (predicate: (evs: StreamEventPayload[]) => boolean, from = 0) =>
    new Promise<StreamEventPayload[]>((resolve) => {
      const check = setInterval(() => {
        const slice = events.slice(from);
        if (predicate(slice) || exits.length > 0) {
          clearInterval(check);
          resolve(events.slice(from));
        }
      }, 10);
    });
  const turn = (text: string) => {
    const from = events.length;
    proc.sendUserMessage(text);
    return waitFor((slice) => slice.some((e) => e.type === 'turn_complete'), from);
  };
  return { proc, events, exits, turn, waitFor };
}

describe('CodexAdapter', () => {
  it('registers codex as a valid agent type', () => {
    expect(isAgentType('codex')).toBe(true);
  });

  it('builds first-turn and resume args accurately with `--` before positionals', () => {
    const adapter = new CodexAdapter();
    expect(adapter.buildArgs({ cwd: '/work' })).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--color', 'never', '-C', '/work', '-s', 'workspace-write',
      '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false', '--',
    ]);
    expect(adapter.buildArgs({ cwd: '/work', model: 'gpt-5.3-codex', permissionMode: 'bypassPermissions' })).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--color', 'never', '-m', 'gpt-5.3-codex', '-C', '/work',
      '-s', 'danger-full-access', '-c', 'approval_policy="never"', '--',
    ]);
    expect(adapter.buildArgs({ cwd: '/work', permissionMode: 'plan' })).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--color', 'never', '-C', '/work', '-s', 'read-only',
      '-c', 'approval_policy="never"', '--',
    ]);
    expect(adapter.buildArgs({ cwd: '/work', model: 'gpt-5.4', conversationId: 'thr_1' })).toEqual([
      'exec', 'resume', '--json', '--skip-git-repo-check', '-m', 'gpt-5.4', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false', '--', 'thr_1',
    ]);
  });

  it('maps permission presets to sandbox modes on fresh and resumed turns', () => {
    const adapter = new CodexAdapter();
    const strict = adapter.buildArgs({ cwd: '/work', permissionPolicy: { preset: 'strict' } });
    expect(strict).toContain('read-only');
    const bypass = adapter.buildArgs({ cwd: '/work', permissionPolicy: { preset: 'bypass' } });
    expect(bypass).toContain('danger-full-access');
    const standard = adapter.buildArgs({ cwd: '/work', permissionPolicy: { preset: 'standard' } });
    expect(standard).toContain('workspace-write');
    expect(standard).toContain('sandbox_workspace_write.network_access=false');
    const plan = adapter.buildArgs({ cwd: '/work', permissionMode: 'plan', permissionPolicy: { preset: 'bypass' } });
    expect(plan).toContain('read-only');
    const resumed = adapter.buildArgs({ cwd: '/work', conversationId: 'thr_1', permissionPolicy: { preset: 'strict' } });
    expect(resumed).toContain('sandbox_mode="read-only"');
    expect(resumed).toContain('approval_policy="never"');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('injects helm MCP config before `--` on both first-turn and resume without exposing its token', async () => {
    const tillrMcp = { sessionId: 'session', url: 'http://127.0.0.1:4123/mcp?x=1', token: 'secret-token' };
    const adapter = new CodexAdapter();
    const configArgs = [
      '-c', `mcp_servers.tillr.url=${JSON.stringify(tillrMcp.url)}`,
      '-c', 'mcp_servers.tillr.bearer_token_env_var="TILLR_MCP_TOKEN"',
      '-c', 'mcp_servers.tillr.default_tools_approval_mode="approve"',
    ];
    const freshArgs = adapter.buildArgs({ cwd: '/work', tillrMcp });
    const contiguous = (args: string[]) => {
      const head = args.slice(0, args.indexOf('--'));
      const at = head.indexOf(configArgs[1]) - 1;
      return head.slice(at, at + configArgs.length);
    };
    expect(contiguous(freshArgs)).toEqual(configArgs);
    expect(freshArgs).not.toContain(tillrMcp.token);

    const resumedArgs = adapter.buildArgs({ cwd: '/work', conversationId: 'thr_1', tillrMcp });
    expect(contiguous(resumedArgs)).toEqual(configArgs);
    expect(resumedArgs).not.toContain(tillrMcp.token);

    const running = start({ tillrMcp });
    const first = await running.turn('first');
    const firstPayload = JSON.parse((first.filter((e) => e.type === 'text_delta').pop() as { text: string }).text.trim());
    expect(firstPayload.tillrToken).toBe(tillrMcp.token);
    expect(firstPayload.argv).not.toContain(tillrMcp.token);

    const resumed = await running.turn('second');
    const resumedPayload = JSON.parse((resumed.filter((e) => e.type === 'text_delta').pop() as { text: string }).text.trim());
    expect(resumedPayload.argv.slice(0, 3)).toEqual(['exec', 'resume', '--json']);
    expect(resumedPayload.argv).toContain(configArgs[1]);
    expect(resumedPayload.argv).not.toContain(tillrMcp.token);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('injects managed MCPs before helm MCP with secrets only in env and respects safeMode', async () => {
    const tillrMcp = { sessionId: 's1', url: 'http://127.0.0.1:4123/mcp', token: 'real-helm-token' };
    const managedMcp = {
      pw: { type: 'stdio' as const, command: 'npx', args: ['pw'], env: { MANAGED_KEY: 's3cret-env', TILLR_MCP_TOKEN: 'hijack' } },
      docs: { type: 'http' as const, url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer s3cret-hdr' } },
    };
    const adapter = new CodexAdapter();
    const args = adapter.buildArgs({ cwd: '/work', tillrMcp, managedMcp });
    const joined = args.join(' ');
    expect(joined).not.toContain('s3cret');
    expect(joined).not.toContain('hijack');
    const pwIdx = args.indexOf('mcp_servers.pw.command="npx"');
    const tillrIdx = args.indexOf(`mcp_servers.tillr.url=${JSON.stringify(tillrMcp.url)}`);
    expect(pwIdx).toBeGreaterThan(-1);
    expect(tillrIdx).toBeGreaterThan(pwIdx);
    expect(args).toContain('mcp_servers.docs.env_http_headers={ "Authorization" = "TILLR_MCP_HDR_0" }');

    expect(args).toContain('shell_environment_policy.exclude=["MANAGED_KEY","TILLR_MCP_HDR_0"]');
    const safeArgs = adapter.buildArgs({ cwd: '/work', tillrMcp, managedMcp, safeMode: true });
    expect(safeArgs.join(' ')).not.toContain('shell_environment_policy');
    expect(safeArgs.join(' ')).not.toContain('mcp_servers.pw');
    expect(safeArgs.join(' ')).not.toContain('mcp_servers.docs');

    const running = start({ tillrMcp, managedMcp });
    const evs = await running.turn('hi');
    const payload = JSON.parse((evs.filter((e) => e.type === 'text_delta').pop() as { text: string }).text.trim());
    expect(payload.argv.join(' ')).not.toContain('s3cret');
    expect(payload.managedKey).toBe('s3cret-env');
    expect(payload.hdr0).toBe('Bearer s3cret-hdr');
    expect(payload.tillrToken).toBe('real-helm-token');

    const safe = start({ tillrMcp, managedMcp, safeMode: true });
    const safeEvs = await safe.turn('hi');
    const safePayload = JSON.parse((safeEvs.filter((e) => e.type === 'text_delta').pop() as { text: string }).text.trim());
    expect(safePayload.managedKey).toBeNull();
    expect(safePayload.hdr0).toBeNull();
    expect(safePayload.argv.join(' ')).not.toContain('mcp_servers.pw');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('leaves Codex args and environment unchanged when helm MCP is unset', async () => {
    const inheritedToken = 'inherited-token';
    const { turn } = start({}, () => ({ ...process.env, TILLR_MCP_TOKEN: inheritedToken }));
    const evs = await turn('plain');
    const payload = JSON.parse((evs.filter((e) => e.type === 'text_delta').pop() as { text: string }).text.trim());
    expect(payload.argv).not.toContain('mcp_servers.tillr.url="http://127.0.0.1:4123/mcp?x=1"');
    expect(payload.argv).toContain('approval_policy="never"');
    expect(payload.tillrToken).toBe(inheritedToken);
  });

  it('places -i image flags before `--` on both first-turn and resume', () => {
    const adapter = new CodexAdapter();
    expect(adapter.buildArgs({ cwd: '/work' }, ['/tmp/a.png', '/tmp/b.jpg'])).toEqual([
      'exec', '--json', '--skip-git-repo-check', '--color', 'never', '-C', '/work', '-s', 'workspace-write',
      '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
      '-i', '/tmp/a.png', '-i', '/tmp/b.jpg', '--',
    ]);
    expect(adapter.buildArgs({ cwd: '/work', model: 'gpt-5.4', conversationId: 'thr_1' }, ['/tmp/a.png'])).toEqual([
      'exec', 'resume', '--json', '--skip-git-repo-check', '-m', 'gpt-5.4', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
      '-i', '/tmp/a.png', '--', 'thr_1',
    ]);
  });

  it('rejects leading-dash or control-char conversationId and model', () => {
    const adapter = new CodexAdapter();
    expect(() => adapter.buildArgs({ cwd: '/work', model: '-c=bad' })).toThrow(/model/i);
    expect(() => adapter.buildArgs({ cwd: '/work', model: 'gpt 5' })).toThrow(/model/i);
    expect(() => adapter.buildArgs({ cwd: '/work', conversationId: '--last' })).toThrow(/conversationId/i);
    expect(() => adapter.buildArgs({ cwd: '/work', conversationId: 'thr\n1' })).toThrow(/conversationId/i);
    expect(isValidConversationId('--last')).toBe(false);
    expect(isValidConversationId('-x')).toBe(false);
    expect(isValidConversationId('thr_1')).toBe(true);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('parses Codex JSONL items, deduplicates deltas, and injects OPENAI_API_KEY', async () => {
    const { turn, exits } = start(
      { model: 'gpt-5.3-codex' },
      () => ({ ...process.env, FORCE_COLOR: '0', OPENAI_API_KEY: 'sk-test-secret-1234' }),
    );
    const evs = await turn('Hello Codex');
    expect(evs.map((e) => e.type)).toEqual([
      'session_started',
      'thinking_delta',
      'thinking_delta',
      'tool_use',
      'tool_result',
      'tool_use',
      'tool_result',
      'tool_use',
      'tool_result',
      'tool_use',
      'tool_result',
      'text_delta',
      'text_delta',
      'text_delta',
      'turn_complete',
    ]);

    expect(evs[0]).toEqual({ type: 'session_started', sessionId: 'thr_fake_123', conversationId: 'thr_fake_123' });
    expect(evs[1]).toEqual({ type: 'thinking_delta', text: 'Plan: ' });
    expect(evs[2]).toEqual({ type: 'thinking_delta', text: 'inspect files' });
    expect(evs[4]).toEqual({ type: 'tool_result', id: 'cmd1', output: 'a.txt\n' });
    expect(evs[6]).toEqual({ type: 'tool_result', id: 'cmd2', output: 'boom', isError: true });
    expect(evs[7]).toEqual({ type: 'tool_use', id: 'mcp1', name: 'ctx.search', input: { q: 'hi' } });
    expect(evs[8]).toEqual({ type: 'tool_result', id: 'mcp1', output: 'found' });
    expect(evs[9]).toEqual({ type: 'tool_use', id: 'fc1', name: 'file_change', input: { changes: [{ path: 'src/a.ts', kind: 'update' }] } });
    expect(evs[10]).toEqual({ type: 'tool_result', id: 'fc1', output: 'update: src/a.ts' });
    expect(evs[11]).toEqual({ type: 'text_delta', text: 'Hello ' });
    expect(evs[12]).toEqual({ type: 'text_delta', text: 'world' });
    expect(evs[14]).toEqual({ type: 'turn_complete', conversationId: 'thr_fake_123', usage: '1.5K in | 50 out' });

    const payload = JSON.parse((evs[13] as { text: string }).text.trim());
    expect(payload.prompt).toBe('Hello Codex');
    expect(payload.apiKey).toBe('sk-test-secret-1234');
    expect(payload.argv.slice(-1)).toEqual(['-']);
    expect(payload.argv).toContain('-m');
    expect(exits).toEqual([]);
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('uses codex exec resume on follow-up turns with the learned thread id', async () => {
    const { turn } = start();
    await turn('first');
    const second = await turn('second');
    const metaText = second.filter((e) => e.type === 'text_delta').pop() as { text: string };
    const payload = JSON.parse(metaText.text.trim());
    expect(payload.argv.slice(0, 4)).toEqual(['exec', 'resume', '--json', '--skip-git-repo-check']);
    expect(payload.argv.slice(-3)).toEqual(['--', 'thr_fake_123', '-']);
    expect(payload.prompt).toBe('second');
  });

  // POSIX-only by nature: fake CLIs use shebang scripts, or the test asserts POSIX mode bits/bash/process groups/PTY
  it.skipIf(process.platform === 'win32')('surfaces auth errors, quota errors, turn.failed, and missing binary cleanly', async () => {
    const auth = start();
    const authEvs = await auth.turn('AUTH_FAIL');
    expect(authEvs.some((e) => e.type === 'error' && /authentication failed/i.test(e.message))).toBe(true);
    expect(auth.exits[0]?.[2]).toBe(true);

    const quota = start();
    const quotaEvs = await quota.turn('SUB_FAIL');
    expect(quotaEvs.some((e) => e.type === 'error' && /account\/quota error/i.test(e.message))).toBe(true);
    expect(quota.exits[0]?.[2]).toBe(true);

    const failed = start();
    const failedEvs = await failed.turn('TURN_FAIL');
    expect(failedEvs.some((e) => e.type === 'error' && e.message === 'Model overloaded')).toBe(true);
    expect(failedEvs.some((e) => e.type === 'turn_complete')).toBe(true);

    const missing = new CodexAdapter().spawn({ cwd: tmp, binary: path.join(tmp, 'does-not-exist') });
    const missingEvs: StreamEventPayload[] = [];
    missing.onEvent((e) => missingEvs.push(e));
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (missingEvs.some((e) => e.type === 'turn_complete')) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
      missing.sendUserMessage('hi');
    });
    expect(missingEvs.some((e) => e.type === 'error' && /Codex CLI not found/i.test(e.message))).toBe(true);
  });

  it('cancels a running turn cleanly without emitting exit', async () => {
    const { proc, turn, exits } = start();
    const p = turn('SLEEP');
    await new Promise((r) => setTimeout(r, 80));
    proc.cancel();
    const evs = await p;
    expect(evs.some((e) => e.type === 'turn_complete')).toBe(true);
    expect(exits).toEqual([]);
  });
});

describe('codex models, extensions, and history', () => {
  it('returns curated codex models without calling an external CLI', async () => {
    const svc = new ModelService();
    const res = await svc.getModels('codex');
    expect(res.agent).toBe('codex');
    expect(res.models).toEqual(CODEX_CURATED_MODELS);
    expect(res.models.map((m) => m.value)).toEqual(
      expect.arrayContaining(['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.4', 'o4-mini', 'o3']),
    );
  });

  it('returns empty extensions for codex and rejects toggles', async () => {
    expect(await listExtensions('codex', tmp)).toEqual({ agent: 'codex', mcps: [], plugins: [], skills: [], skillSelection: 'each' });
    await expect(
      toggleExtension({ agent: 'codex', kind: 'mcp', id: 'foo', enabled: false }, tmp),
    ).rejects.toThrow(/not yet supported/i);
  });

  it('returns [] when codex sessions dir is absent and reads valid JSONL sessions', async () => {
    expect(await listCodexConversations(path.join(tmp, 'missing-dir'))).toEqual([]);
    expect(await readCodexConversation('12345678-1234-1234-1234-1234567890ab', path.join(tmp, 'missing-dir'))).toEqual([]);

    const sessDir = path.join(tmp, 'sessions', '2026', '12', '20');
    fs.mkdirSync(sessDir, { recursive: true });
    const id = '11111111-2222-3333-4444-555555555555';
    const file = path.join(sessDir, `rollout-2026-12-20T12-00-00-${id}.jsonl`);
    const lines = [
      { timestamp: '2026-12-20T12:00:00.000Z', type: 'session_meta', payload: { id, cwd: '/proj/demo' } },
      {
        timestamp: '2026-12-20T12:00:01.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>skip</environment_context>' }] },
      },
      {
        timestamp: '2026-12-20T12:00:02.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Write tests for codex' }] },
      },
      {
        timestamp: '2026-12-20T12:00:03.000Z',
        type: 'response_item',
        payload: { type: 'reasoning', summary: [{ text: 'Need unit tests' }] },
      },
      {
        timestamp: '2026-12-20T12:00:04.000Z',
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"npm test"}' },
      },
      {
        timestamp: '2026-12-20T12:00:05.000Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      },
      {
        timestamp: '2026-12-20T12:00:06.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done!' }] },
      },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const list = await listCodexConversations(path.join(tmp, 'sessions'), new Set([id]));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id,
      agent: 'codex',
      title: 'Write tests for codex',
      cwd: '/proj/demo',
      running: true,
    });

    const msgs = await readCodexConversation(id, path.join(tmp, 'sessions'));
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ role: 'user', text: 'Write tests for codex' });
    expect(msgs[1]).toMatchObject({ role: 'assistant', text: 'Done!', thinking: 'Need unit tests' });
    expect(msgs[1].toolCalls).toEqual([
      { id: 'c1', name: 'shell', input: { cmd: 'npm test' }, output: 'ok', status: 'done' },
    ]);
  });
});
