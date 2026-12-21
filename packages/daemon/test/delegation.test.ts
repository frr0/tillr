import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { DelegationManager } from '../src/delegation/delegationManager.js';

class FakeAdapter implements AgentAdapter {
  readonly agent: AgentAdapter['agent'];
  processes: FakeProcess[] = [];
  constructor(agent: AgentAdapter['agent']) { this.agent = agent; }
  buildArgs(): string[] { return []; }
  spawn(): AgentProcess {
    const proc = new FakeProcess();
    this.processes.push(proc);
    return proc;
  }
}

class FakeProcess implements AgentProcess {
  listeners = new Set<(ev: StreamEventPayload) => void>();
  exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  killed = false;
  onSend?: (text: string) => void;
  sendUserMessage(text: string): void { this.onSend?.(text); }
  cancel(): void { this.kill(); }
  kill(): void { this.killed = true; }
  onEvent(cb: (ev: StreamEventPayload) => void): void { this.listeners.add(cb); }
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void { this.exitListeners.add(cb); }
  emit(event: StreamEventPayload): void { for (const cb of this.listeners) cb(event); }
  exit(code = 0): void { for (const cb of this.exitListeners) cb(code, null); }
}

const waitFor = async <T>(read: () => T | undefined): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for delegation');
};

async function makeRepo(): Promise<{ dir: string; root: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-delegate-'));
  const root = path.join(dir, 'repo');
  await fs.mkdir(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init'], { cwd: root });
  return { dir, root };
}

const makeManager = (
  root: string,
  adapters: Record<'agy' | 'claude' | 'codex', FakeAdapter>,
  options: { quota?: { claude: { fiveHourRemaining: number | null; weeklyRemaining: number | null }; agy: { fiveHourRemaining: number | null; weeklyRemaining: number | null } }; timeoutMs?: number; capacityAvailable?: boolean } = {},
) => {
  const events: StreamEventPayload[] = [];
  const manager = new DelegationManager({
    adapters,
    quota: { getQuota: async () => options.quota ?? {
      claude: { fiveHourRemaining: 80, weeklyRemaining: 90 },
      agy: { fiveHourRemaining: 80, weeklyRemaining: 90 },
    } },
    worktreesRoot: path.join(path.dirname(root), 'worktrees'),
    getParentCwd: () => root,
    reserveProcess: () => options.capacityAvailable === false ? null : () => undefined,
    emit: (_parentId, event) => events.push(event),
    updateSubagent: () => undefined,
    timeoutMs: options.timeoutMs ?? 1000,
    progressThrottleMs: 0,
  });
  return { manager, events };
};

describe('DelegationManager', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

  it('returns only the final summary and worktree metadata, not transcript events', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager, events } = makeManager(root, adapters);
    const child = adapters.codex;
    const run = manager.delegate('parent', 'codex', 'implement task', new AbortController().signal);
    await waitFor(() => child.processes[0]);
    child.processes[0].onSend = undefined;
    child.processes[0].emit({ type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'secret command' } });
    child.processes[0].emit({ type: 'tool_result', id: 'tool-1', output: 'Private transcript' });
    child.processes[0].emit({ type: 'text_delta', text: 'Final summary' });
    child.processes[0].exit();
    const result = await run;
    expect(result.summary).toContain('Final summary');
    expect(result.status).toBe('done');
    expect(JSON.stringify(result)).not.toContain('Private transcript');
    expect(events.map((event) => event.type)).toEqual(['delegation_started', 'delegation_progress', 'delegation_finished']);
    expect(JSON.stringify(events.find((event) => event.type === 'delegation_progress'))).not.toContain('secret command');
  });

  it('creates a dedicated worktree and can discard it with its branch', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters);
    const run = manager.delegate('parent', 'claude', 'task', new AbortController().signal);
    await waitFor(() => adapters.claude.processes[0]);
    const started = await waitFor(() => manager.list('parent')[0]);
    expect(started.worktreePath).not.toBe(root);
    await fs.writeFile(path.join(started.worktreePath, 'new-file.txt'), 'delegated result\n');
    adapters.claude.processes[0].emit({ type: 'text_delta', text: 'done' });
    adapters.claude.processes[0].exit();
    const result = await run;
    expect(result.branch).toMatch(/^helm\/delegate-/);
    expect(result.changedFiles).toContain('new-file.txt');
    expect(await manager.diff('parent', result.delegationId)).toContain('delegated result');
    expect(await fs.stat(result.worktreePath)).toBeTruthy();
    await manager.discard('parent', result.delegationId);
    await expect(fs.stat(result.worktreePath)).rejects.toThrow();
    expect(execFileSync('git', ['branch', '--list', result.branch], { cwd: root, encoding: 'utf8' }).trim()).toBe('');
  });

  it('refuses when a tracked provider quota is below ten percent', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters, { quota: {
      claude: { fiveHourRemaining: 9, weeklyRemaining: 80 }, agy: { fiveHourRemaining: 90, weeklyRemaining: 90 },
    } });
    await expect(manager.delegate('parent', 'claude', 'task', new AbortController().signal)).rejects.toThrow(/quota/i);
    expect(adapters.claude.processes).toHaveLength(0);
  });

  it('refuses when the daemon process limit is full', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters, { capacityAvailable: false });
    await expect(manager.delegate('parent', 'codex', 'task', new AbortController().signal)).rejects.toThrow(/maximum concurrent/i);
    expect(adapters.codex.processes).toHaveLength(0);
  });

  it('refuses a second active delegation from the same parent', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters);
    const run = manager.delegate('parent', 'codex', 'first', new AbortController().signal);
    await waitFor(() => adapters.codex.processes[0]);
    await expect(manager.delegate('parent', 'claude', 'second', new AbortController().signal)).rejects.toThrow(/active delegation/i);
    adapters.codex.processes[0].exit();
    await run;
  });

  it('serializes agy delegations globally', async () => {
    const first = await makeRepo(); const second = await makeRepo(); dirs.push(first.dir, second.dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(first.root, adapters);
    const run = manager.delegate('parent-1', 'agy', 'first', new AbortController().signal);
    await waitFor(() => adapters.agy.processes[0]);
    await expect(manager.delegate('parent-2', 'agy', 'second', new AbortController().signal)).rejects.toThrow(/agy.*active|active.*agy/i);
    adapters.agy.processes[0].exit();
    await run;
    expect(second.root).toBeTruthy();
  });

  it('kills the child on MCP cancellation and timeout', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters, { timeoutMs: 30 });
    const abort = new AbortController();
    const cancelled = manager.delegate('parent', 'codex', 'cancel', abort.signal);
    await waitFor(() => adapters.codex.processes[0]);
    abort.abort();
    expect((await cancelled).status).toBe('cancelled');
    expect(adapters.codex.processes[0].killed).toBe(true);
    const timedOut = manager.delegate('parent-2', 'claude', 'timeout', new AbortController().signal);
    await waitFor(() => adapters.claude.processes[0]);
    expect((await timedOut).status).toBe('failed');
    expect(adapters.claude.processes[0].killed).toBe(true);
  });
});
