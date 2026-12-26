import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { StreamEventPayload, SubagentInfo } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import type { PermissionPolicy } from '@tillr/shared';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';
import { DelegationManager } from '../src/delegation/delegationManager.js';

class FakeAdapter implements AgentAdapter {
  readonly agent: AgentAdapter['agent'];
  processes: FakeProcess[] = [];
  constructor(agent: AgentAdapter['agent']) { this.agent = agent; }
  buildArgs(): string[] { return []; }
  spawnOptions: Parameters<AgentAdapter['spawn']>[0][] = [];
  spawn(opts: Parameters<AgentAdapter['spawn']>[0]): AgentProcess {
    this.spawnOptions.push(opts);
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
  // Each delegation creates a git worktree first, which can take seconds on a busy Windows runner.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for delegation');
};

async function makeRepo(): Promise<{ dir: string; root: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-delegate-'));
  const root = path.join(dir, 'repo');
  await fs.mkdir(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init'], { cwd: root });
  return { dir, root };
}

const makeManager = (
  root: string,
  adapters: Record<'agy' | 'claude' | 'codex', FakeAdapter>,
  options: { quota?: { claude: { fiveHourRemaining: number | null; weeklyRemaining: number | null }; agy: { fiveHourRemaining: number | null; weeklyRemaining: number | null } }; timeoutMs?: number; progressThrottleMs?: number; capacityAvailable?: boolean; parent?: { permissionMode?: 'auto' | 'bypassPermissions' | 'plan'; safeMode: boolean; permissionPolicy?: { preset: 'strict' | 'standard' | 'bypass' } } } = {},
) => {
  const events: StreamEventPayload[] = [];
  const subagentUpdates: Array<{ id: string; subagent: SubagentInfo | null }> = [];
  const manager = new DelegationManager({
    adapters,
    quota: { getQuota: async () => options.quota ?? {
      claude: { fiveHourRemaining: 80, weeklyRemaining: 90 },
      agy: { fiveHourRemaining: 80, weeklyRemaining: 90 },
    } },
    worktreesRoot: path.join(path.dirname(root), 'worktrees'),
    getParentCwd: () => root,
    reserveProcess: () => options.capacityAvailable === false ? null : () => undefined,
    getParentPermissions: () => options.parent ?? { safeMode: false, permissionPolicy: { preset: 'standard' as const } },
    emit: (_parentId, event) => events.push(event),
    updateSubagent: (_parentId, id, subagent) => subagentUpdates.push({ id, subagent }),
    timeoutMs: options.timeoutMs ?? 1000,
    progressThrottleMs: options.progressThrottleMs ?? 0,
  });
  return { manager, events, subagentUpdates };
};

describe('DelegationManager', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

  it('returns only the final summary and worktree metadata, not transcript events', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager, events, subagentUpdates } = makeManager(root, adapters);
    const child = adapters.codex;
    const run = manager.delegate('parent', 'codex', 'implement task', new AbortController().signal);
    await waitFor(() => child.processes[0]);
    child.processes[0].emit({ type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'secret command' } });
    child.processes[0].emit({ type: 'tool_result', id: 'tool-1', output: 'Private transcript' });
    child.processes[0].emit({ type: 'text_delta', text: 'Final summary' });
    child.processes[0].emit({ type: 'turn_complete' });
    const result = await run;
    expect(child.processes[0].killed).toBe(true);
    expect(result.summary).toBe('Final summary');
    expect(result.status).toBe('done');
    expect(JSON.stringify(result)).not.toContain('Private transcript');
    expect(events.map((event) => event.type)).toEqual(['delegation_started', 'delegation_progress', 'delegation_finished']);
    expect(JSON.stringify(events.find((event) => event.type === 'delegation_progress'))).not.toContain('secret command');
    expect(subagentUpdates[0].subagent).toMatchObject({
      id: result.delegationId,
      name: 'implement task',
      kind: 'delegation',
      engine: 'codex',
      branch: result.branch,
      status: 'running',
      activity: 'Starting delegated task',
    });
    expect(subagentUpdates[1].subagent).toMatchObject({
      kind: 'delegation',
      engine: 'codex',
      toolCount: 1,
      activity: 'Using command_execution',
      recentTools: [{ id: 'tool-1', name: 'command_execution', status: 'running' }],
    });
    expect(JSON.stringify(subagentUpdates[1].subagent)).not.toContain('secret command');
    expect(subagentUpdates[2].subagent).toMatchObject({
      kind: 'delegation',
      engine: 'codex',
      status: 'running',
      toolCount: 1,
      recentTools: [{ id: 'tool-1', name: 'command_execution', status: 'done' }],
    });
    expect(subagentUpdates[3].subagent).toMatchObject({
      id: result.delegationId,
      name: 'implement task',
      kind: 'delegation',
      engine: 'codex',
      branch: result.branch,
      status: 'done',
      summary: 'Final summary',
      changedFiles: [],
      toolCount: 1,
      recentTools: [{ id: 'tool-1', name: 'command_execution', status: 'done' }],
      endedAt: expect.any(String),
    });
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
    adapters.claude.processes[0].emit({ type: 'turn_complete' });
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
    adapters.codex.processes[0].emit({ type: 'turn_complete' });
    await run;
  });

  it('serializes agy delegations globally', async () => {
    const first = await makeRepo(); dirs.push(first.dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(first.root, adapters);
    const run = manager.delegate('parent-1', 'agy', 'first', new AbortController().signal);
    await waitFor(() => adapters.agy.processes[0]);
    await expect(manager.delegate('parent-2', 'agy', 'second', new AbortController().signal)).rejects.toThrow(/agy.*active|active.*agy/i);
    adapters.agy.processes[0].emit({ type: 'turn_complete' });
    await run;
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

  it('preserves cancellation error on subagent updates and trailing-edge flushes tool_result', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager, subagentUpdates } = makeManager(root, adapters, { progressThrottleMs: 40 });
    const run = manager.delegate('parent', 'codex', 'throttled task', new AbortController().signal);
    await waitFor(() => adapters.codex.processes[0]);
    const proc = adapters.codex.processes[0];
    // First tool_use emits immediately; tool_result arrives inside the throttle window.
    proc.emit({ type: 'tool_use', id: 't1', name: 'Read', input: {} });
    const countAfterToolUse = subagentUpdates.length;
    proc.emit({ type: 'tool_result', id: 't1', output: 'ok' });
    expect(subagentUpdates.length).toBe(countAfterToolUse);
    await waitFor(() => subagentUpdates.length > countAfterToolUse ? true : undefined);
    expect(subagentUpdates.at(-1)?.subagent?.recentTools).toEqual([{ id: 't1', name: 'Read', status: 'done' }]);

    await manager.cancel('parent', subagentUpdates[0].id);
    const result = await run;
    expect(result.status).toBe('cancelled');
    expect(result.error).toBe('Delegation cancelled');
    expect(subagentUpdates.at(-1)?.subagent).toMatchObject({ status: 'error', error: 'Delegation cancelled' });
  });

  it('fails on error events before turn_complete and when the child exits early', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters);
    const first = manager.delegate('parent', 'codex', 'task', new AbortController().signal);
    await waitFor(() => adapters.codex.processes[0]);
    adapters.codex.processes[0].emit({ type: 'error', message: 'codex: ENOENT' });
    adapters.codex.processes[0].emit({ type: 'turn_complete' });
    const failed = await first;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('ENOENT');
    const second = manager.delegate('parent', 'claude', 'task', new AbortController().signal);
    await waitFor(() => adapters.claude.processes[0]);
    adapters.claude.processes[0].exit(0);
    expect((await second).status).toBe('failed');
  });

  it('computes changed files and diff against the base commit including commits and odd names', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters);
    const run = manager.delegate('parent', 'codex', 'task', new AbortController().signal);
    await waitFor(() => adapters.codex.processes[0]);
    const info = await waitFor(() => manager.list('parent')[0]);
    await fs.writeFile(path.join(info.worktreePath, 'committed file.txt'), 'committed\n');
    execFileSync('git', ['add', '-A'], { cwd: info.worktreePath });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'child'], { cwd: info.worktreePath });
    await fs.writeFile(path.join(info.worktreePath, 'ünï untracked.txt'), 'untracked\n');
    adapters.codex.processes[0].emit({ type: 'turn_complete' });
    const result = await run;
    expect(result.changedFiles.sort()).toEqual(['committed file.txt', 'ünï untracked.txt']);
    const diff = await manager.diff('parent', result.delegationId);
    expect(diff).toContain('committed');
    expect(diff).toContain('untracked');
  });

  it('registers children with helm-mcp under the parent policy, without delegate, and unregisters them', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const host = new TillrMcpHost({ emit: () => undefined });
    await host.start();
    try {
      const denyRule = { effect: 'deny' as const, tool: 'Read', path: '**/.env*' };
      const policies = {
        standard: { preset: 'standard' as const, rules: [denyRule] } as PermissionPolicy,
        bypass: { preset: 'bypass' as const } as PermissionPolicy,
      };
      const cases: Array<['claude' | 'codex' | 'agy', keyof typeof policies, 'auto' | 'bypassPermissions' | undefined]> = [
        ['claude', 'standard', 'auto'], ['codex', 'standard', 'auto'], ['agy', 'standard', 'auto'], ['claude', 'bypass', 'bypassPermissions'],
      ];
      for (const [i, [agent, key, mode]] of cases.entries()) {
        const manager = new DelegationManager({
          adapters, quota: { getQuota: async () => ({ claude: { fiveHourRemaining: 90, weeklyRemaining: 90 }, agy: { fiveHourRemaining: 90, weeklyRemaining: 90 } }) },
          worktreesRoot: path.join(path.dirname(root), 'worktrees'), getParentCwd: () => root,
          getParentPermissions: () => ({ permissionMode: mode, safeMode: true, disableSkills: true, permissionPolicy: policies[key] }),
          tillrMcp: host, reserveProcess: () => () => undefined, emit: () => undefined, updateSubagent: () => undefined,
        });
        const before = adapters[agent].processes.length;
        const pending = manager.delegate(`parent-${i}`, agent, 'task', new AbortController().signal);
        const proc = await waitFor(() => adapters[agent].processes[before]);
        const opts = adapters[agent].spawnOptions.at(-1)!;
        expect(opts.permissionPolicy).toEqual(policies[key]);
        expect(opts.permissionMode).toBe(mode);
        expect(opts.safeMode).toBe(true);
        expect(opts.disableSkills).toBe(true);
        expect(opts.tillrMcp).toMatchObject({ sessionId: expect.stringMatching(/^delegation-/), token: expect.any(String) });
        expect(opts.tillrMcp?.hookUrl !== undefined).toBe(agent === 'claude' || agent === 'agy');
        if (agent === 'claude') expect(opts.tillrMcp?.hookUrl).toBe(host.hookUrl);
        if (agent === 'agy') expect(opts.tillrMcp?.hookUrl).toBe(host.agyHookUrl);
        if (agent === 'agy') expect(AgyAdapter.acpArgs(opts)).toEqual(['acp', '--sandbox']);
        const probe = () => fetch(opts.tillrMcp!.url, { method: 'POST', headers: { authorization: `Bearer ${opts.tillrMcp!.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
        expect((await probe()).status).not.toBe(401);
        proc.emit({ type: 'turn_complete' });
        await pending;
        expect((await probe()).status).toBe(401);
      }
    } finally {
      await host.close();
    }
  });

  it('cancels all active delegations and forgets a removed parent session', async () => {
    const { dir, root } = await makeRepo(); dirs.push(dir);
    const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), agy: new FakeAdapter('agy') };
    const { manager } = makeManager(root, adapters);
    const run = manager.delegate('parent', 'codex', 'task', new AbortController().signal);
    await waitFor(() => adapters.codex.processes[0]);
    manager.cancelAll();
    expect((await run).status).toBe('cancelled');
    expect(adapters.codex.processes[0].killed).toBe(true);
    manager.forgetSession('parent');
    expect(manager.list('parent')).toHaveLength(0);
  });
});
