import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEventPayload } from '@tillr/shared';
import type { SessionEventContext, SessionManager } from '../src/sessions/sessionManager.js';
import { runVerificationCommand, Supervisor, SupervisorConflictError, type CheckRunner } from '../src/supervisor.js';
import { VerifyStore } from '../src/verifyStore.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

class FakeManager {
  hooks = new Set<(ctx: SessionEventContext, event: StreamEventPayload) => void>();
  events: StreamEventPayload[] = [];
  followups: Array<{ text: string; source?: string }> = [];
  changesError = false;
  running = false;
  changes: string[] | undefined = ['changed.ts'];
  context: SessionEventContext = { sessionId: 's1', agent: 'opencode', cwd: '/', conversationId: 'c1', lastAssistantText: '', rewinding: false };
  removedHooks = new Set<(id: string) => void>();
  addSessionRemovedHook(hook: (id: string) => void) { this.removedHooks.add(hook); return () => this.removedHooks.delete(hook); }
  addEventHook(hook: (ctx: SessionEventContext, event: StreamEventPayload) => void) { this.hooks.add(hook); return () => this.hooks.delete(hook); }
  emitSessionEvent(_id: string, event: StreamEventPayload) { this.events.push(event); }
  enqueueMessage(_id: string, text: string, _images?: undefined, source?: 'user' | 'supervisor') { this.followups.push({ text, source }); }
  getSupervisorContext() { return { cwd: this.context.cwd, projectCwd: this.context.cwd, agent: this.context.agent, rewinding: false, lastActivityAt: Date.now(), running: this.running }; }
  async getCompletedTurnChanges() { if (this.changesError) throw new Error('boom'); return this.changes; }
  emit(event: StreamEventPayload) { for (const hook of this.hooks) hook(this.context, event); }
}

async function setup(runCheck: CheckRunner, maxRetries = 3, agent: SessionEventContext['agent'] = 'opencode', watchdogMs?: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-supervisor-'));
  const manager = new FakeManager();
  manager.context = { ...manager.context, cwd: root, agent };
  const store = new VerifyStore(path.join(root, 'verify.json'));
  await store.set(root, { checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true });
  const notifications: string[] = [];
  const supervisor = new Supervisor({
    manager: manager as unknown as SessionManager,
    verifyStore: store,
    quotaService: { getQuota: async () => ({ agy: { fiveHourRemaining: 100 }, claude: { fiveHourRemaining: 100 } }) } as never,
    runCheck,
    watchdogMs,
    notify: (_ctx, message) => notifications.push(message),
  });
  await supervisor.setSettings('s1', root, { enabled: true, maxRetries });
  return { root, manager, store, supervisor, notifications };
}

async function until(cond: () => boolean, timeoutMs = 5000) {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error('until: condition not met in time');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => vi.useRealTimers());

describe('Supervisor', () => {
  it('passes verification and skips a turn without file changes', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    const f = await setup(run);
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.events.some((e) => e.type === 'verification' && e.phase === 'passed'));
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'passed' }));
      f.manager.events.length = 0;
      f.manager.changes = [];
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.events.some((e) => e.type === 'verification' && e.phase === 'skipped'));
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'skipped' }));
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('sends one marked follow-up after failure and notifies after a retry passes', async () => {
    let calls = 0;
    const f = await setup(async () => ++calls === 1
      ? { exitCode: 1, durationMs: 2, outputTail: 'test failed' }
      : { exitCode: 0, durationMs: 1, outputTail: '' });
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.followups.length === 1);
      expect(f.manager.followups).toEqual([{
        source: 'supervisor',
        text: 'Verification failed (attempt 1/3):\n$ npm test (exit 1)\ntest failed\nFix the errors and keep the change minimal.',
      }]);
      f.manager.emit({ type: 'user_message', text: 'fix it', source: 'supervisor' });
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.events.some((e) => e.type === 'verification' && e.phase === 'passed'));
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'passed', attempt: 1 }));
      expect(f.notifications).toEqual(['Verification passed after retry']);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('runs checks on demand and cancels them without touching the turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let signalSeen: AbortSignal | undefined;
    const f = await setup(async (_cmd, _cwd, signal) => { signalSeen = signal; await gate; return { exitCode: 0, durationMs: 1, outputTail: '' }; });
    try {
      f.manager.running = true;
      await expect(f.supervisor.runNow('s1')).rejects.toBeInstanceOf(SupervisorConflictError);
      f.manager.running = false;
      await f.supervisor.runNow('s1');
      await until(() => signalSeen !== undefined);
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'running', attempt: 0 }));
      await expect(f.supervisor.runNow('s1')).rejects.toBeInstanceOf(SupervisorConflictError);
      expect(f.supervisor.cancelChecks('s1')).toBe(true);
      expect(signalSeen?.aborted).toBe(true);
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'interrupted' }));
      expect(f.supervisor.cancelChecks('s1')).toBe(false);
      release();
      await flush();
      expect(f.manager.events.filter((e) => e.type === 'verification' && e.phase === 'passed')).toHaveLength(0);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }

    const empty = await setup(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    try {
      await empty.store.set(empty.root, { checks: [], defaultEnabled: true });
      await expect(empty.supervisor.runNow('s1')).rejects.toBeInstanceOf(SupervisorConflictError);
    } finally { empty.supervisor.dispose(); await fs.rm(empty.root, { recursive: true, force: true }); }
  });

  it('gives up at the retry limit and on a low Claude quota', async () => {
    let n = 0;
    const limited = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: `error ${++n}` }), 1);
    try {
      limited.manager.emit({ type: 'turn_complete' });
      await until(() => limited.manager.followups.length === 1);
      expect(limited.manager.followups).toHaveLength(1);
      expect(limited.manager.followups[0].text).toContain('attempt 1/1');
      limited.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      limited.manager.emit({ type: 'turn_complete' });
      await until(() => limited.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up'));
      expect(limited.manager.followups).toHaveLength(1);
      expect(limited.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'max_retries' }));
    } finally { limited.supervisor.dispose(); await fs.rm(limited.root, { recursive: true, force: true }); }

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-quota-'));
    const manager = new FakeManager();
    manager.context = { ...manager.context, cwd: root, agent: 'claude' };
    const store = new VerifyStore(path.join(root, 'verify.json'));
    await store.set(root, { checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true });
    const supervisor = new Supervisor({
      manager: manager as unknown as SessionManager,
      verifyStore: store,
      quotaService: { getQuota: async () => ({ agy: { fiveHourRemaining: 100 }, claude: { fiveHourRemaining: 10 } }) } as never,
      runCheck: async () => ({ exitCode: 1, durationMs: 1, outputTail: 'quota failure' }),
    });
    await supervisor.setSettings('s1', root, { enabled: true, quotaThresholdPct: 15 });
    expect(await supervisor.getSettings('s1', root)).toMatchObject({ enabled: true, maxRetries: 3 });
    expect((await store.get(root)).checks).toHaveLength(1);
    try {
      manager.emit({ type: 'turn_complete' });
      await until(() => manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up'));
      expect(manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'quota_10_below_15' }));
    } finally { supervisor.dispose(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('gives up when a fix turn changes no files and when the retry watchdog expires', async () => {
    const noChanges = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'first failure' }));
    try {
      noChanges.manager.emit({ type: 'turn_complete' });
      await until(() => noChanges.manager.followups.length === 1);
      noChanges.manager.changes = [];
      noChanges.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      noChanges.manager.emit({ type: 'turn_complete' });
      await until(() => noChanges.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up'));
      expect(noChanges.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_no_file_changes' }));
    } finally { noChanges.supervisor.dispose(); await fs.rm(noChanges.root, { recursive: true, force: true }); }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const watchdog = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'wait for fix' }), 3, 'opencode', 100);
    try {
      watchdog.manager.emit({ type: 'turn_complete' });
      await until(() => watchdog.manager.followups.length === 1);
      expect(watchdog.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up')).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(watchdog.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_no_activity' }));
    } finally { watchdog.supervisor.dispose(); await fs.rm(watchdog.root, { recursive: true, force: true }); }
  });

  it('kills the whole verification process group when cancelled', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-kill-'));
    const pidFile = path.join(root, 'child.pid');
    const controller = new AbortController();
    try {
      // In Git Bash `$!` is an MSYS PID; the Windows PID that process.kill() needs is in /proc/<pid>/winpid. Wait for
      // the exec first: until then winpid still names the intermediate process that is about to exit.
      const writePid = process.platform === 'win32'
        ? `until grep -q sleep /proc/$!/exename; do :; done; cat /proc/$!/winpid > '${pidFile}'`
        : `echo $! > '${pidFile}'`;
      const check = runVerificationCommand(`sleep 30 & ${writePid}; wait`, root, controller.signal);
      let childPid = 0;
      await vi.waitFor(async () => {
        childPid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')) || 0;
        expect(childPid).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 25 });
      expect(() => process.kill(childPid, 0)).not.toThrow();
      controller.abort();
      expect(await check).toMatchObject({ exitCode: 130 });
      await vi.waitFor(async () => {
        try {
          process.kill(childPid, 0);
        } catch {
          return;
        }
        // In containers whose PID 1 does not reap orphans, a SIGKILLed grandchild remains a zombie (state Z).
        const stat = process.platform === 'linux' ? await fs.readFile(`/proc/${childPid}/stat`, 'utf8').catch(() => '') : '';
        const state = stat.slice(stat.lastIndexOf(') ') + 2, stat.lastIndexOf(') ') + 3);
        expect(state).toBe('Z');
      }, { timeout: 2000, interval: 20 });
    } finally { controller.abort(); await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
  });

  it('settles a cancelled check with 130 only after the kill promise, even if the child closes first', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-killwait-'));
    const controller = new AbortController();
    let releaseKill!: () => void;
    const kills: number[] = [];
    try {
      const check = runVerificationCommand('exit 7', root, controller.signal, {
        kill: () => { kills.push(1); return new Promise<void>((resolve) => { releaseKill = resolve; }); },
      });
      controller.abort();
      let settled = false;
      void check.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 600)); // the child has closed on its own by now
      expect(settled).toBe(false);
      releaseKill();
      expect(await check).toMatchObject({ exitCode: 130 });
      expect(kills).toHaveLength(1);
    } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
  });

  it('aborts a running check on Stop and ignores a turn while rewinding', async () => {
    let aborted = false;
    let started = false;
    const f = await setup((_command, _cwd, signal) => new Promise((resolve) => {
      started = true;
      signal.addEventListener('abort', () => { aborted = true; resolve({ exitCode: 130, durationMs: 1, outputTail: '' }); }, { once: true });
    }));
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => started);
      f.supervisor.cancel('s1');
      await until(() => aborted);
      expect(aborted).toBe(true);
      expect(f.manager.events.filter((e) => e.type === 'verification' && e.phase !== 'running')).toEqual([]);

      f.manager.events.length = 0;
      f.manager.context = { ...f.manager.context, rewinding: true };
      f.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(f.manager.events).toEqual([]);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('stops on an identical failure and aborts a pending check when the user takes over', async () => {
    const f = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'same   error' }));
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.followups.length === 1);
      f.manager.emit({ type: 'user_message', text: 'supervisor follow-up', source: 'supervisor' });
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up'));
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_repeated_failure' }));
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }

    let started = false;
    const g = await setup((_command, _cwd, signal) => new Promise((resolve) => {
      started = true;
      signal.addEventListener('abort', () => resolve({ exitCode: 130, durationMs: 1, outputTail: '' }), { once: true });
    }));
    try {
      g.manager.emit({ type: 'turn_complete' });
      await until(() => started);
      g.manager.emit({ type: 'user_message', text: 'cancel now', source: 'user' });
      await flush();
      expect(g.manager.events).not.toContainEqual(expect.objectContaining({ type: 'verification', phase: 'failed' }));
      // The running card is resolved exactly once.
      expect(g.manager.events.filter((e) => e.type === 'verification' && e.phase === 'gave_up' && e.reason === 'interrupted')).toHaveLength(1);
      g.manager.emit({ type: 'user_message', text: 'again', source: 'user' });
      expect(g.manager.events.filter((e) => e.type === 'verification' && e.phase === 'gave_up')).toHaveLength(1);
    } finally { g.supervisor.dispose(); await fs.rm(g.root, { recursive: true, force: true }); }
  });

  it('runNow refuses when a turn starts during its awaits', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    const f = await setup(run);
    try {
      const original = f.manager.getSupervisorContext.bind(f.manager);
      let calls = 0;
      f.manager.getSupervisorContext = () => ({ ...original(), running: ++calls > 1 });
      await expect(f.supervisor.runNow('s1')).rejects.toBeInstanceOf(SupervisorConflictError);
      await flush();
      expect(run).not.toHaveBeenCalled();
      expect(f.manager.events).toEqual([]);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('runs checks when change tracking is unavailable (undefined or error)', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    const f = await setup(run);
    try {
      f.manager.changes = undefined;
      f.manager.emit({ type: 'turn_complete' });
      await until(() => run.mock.calls.length === 1);
      expect(run).toHaveBeenCalledTimes(1);
      f.manager.changesError = true;
      f.manager.emit({ type: 'turn_complete' });
      await until(() => run.mock.calls.length === 2);
      expect(run).toHaveBeenCalledTimes(2);
      expect(f.manager.events.some((e) => e.type === 'verification' && e.phase === 'skipped')).toBe(false);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('does not run the watchdog while checks execute or after checks become empty', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let release: (() => void) | undefined;
    let calls = 0;
    const f = await setup(async () => {
      if (++calls === 1) return { exitCode: 1, durationMs: 1, outputTail: 'e1' };
      await new Promise<void>((resolve) => { release = resolve; });
      return { exitCode: 0, durationMs: 1, outputTail: '' };
    }, 3, 'opencode', 100);
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.followups.length === 1);
      f.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      f.manager.emit({ type: 'turn_complete' });
      // The second check run is blocked on `release`; wait until it actually started, then outlive the watchdog.
      await until(() => release !== undefined);
      await vi.advanceTimersByTimeAsync(300);
      expect(f.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up')).toBe(false);
      release?.();
      await until(() => f.manager.events.some((e) => e.type === 'verification' && e.phase === 'passed'));
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'passed' }));
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }

    const g = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'e' }), 3, 'opencode', 100);
    try {
      g.manager.emit({ type: 'turn_complete' });
      await until(() => g.manager.followups.length === 1);
      await g.store.set(g.root, { checks: [], defaultEnabled: true });
      const getSpy = vi.spyOn(g.store, 'get');
      g.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      g.manager.emit({ type: 'turn_complete' });
      await until(() => getSpy.mock.calls.length > 0);
      // Wait for verifyStore.get() and the microtask continuation of handleTurn before advancing the watchdog timer.
      await getSpy.mock.results[0].value;
      await vi.advanceTimersByTimeAsync(300);
      expect(g.manager.events.some((e) => e.type === 'verification' && e.phase === 'gave_up')).toBe(false);
    } finally { g.supervisor.dispose(); await fs.rm(g.root, { recursive: true, force: true }); }
  });

  it('gives up with reason interrupted when a fix turn is interrupted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'e' }), 3, 'opencode', 100);
    try {
      f.manager.emit({ type: 'turn_complete' });
      await until(() => f.manager.followups.length === 1);
      f.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      f.manager.emit({ type: 'turn_interrupted', reason: 'process_exit', at: new Date().toISOString() } as StreamEventPayload);
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'interrupted' }));
      f.manager.events.length = 0;
      await vi.advanceTimersByTimeAsync(300);
      expect(f.manager.events).toEqual([]);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('drops per-session state when the session is removed', async () => {
    const f = await setup(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    try {
      expect((f.supervisor as unknown as { states: Map<string, unknown> }).states.has('s1')).toBe(true);
      for (const hook of f.manager.removedHooks) hook('s1');
      expect((f.supervisor as unknown as { states: Map<string, unknown> }).states.has('s1')).toBe(false);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('normalizes a non-finite quota threshold', async () => {
    const f = await setup(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    try {
      const next = await f.supervisor.setSettings('s1', f.root, { quotaThresholdPct: Number.NaN });
      expect(next.quotaThresholdPct).toBe(15);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('does not spawn when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await runVerificationCommand('echo hi', '/', controller.signal)).toMatchObject({ exitCode: 130, outputTail: '' });
  });
});
