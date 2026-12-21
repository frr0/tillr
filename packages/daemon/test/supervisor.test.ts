import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEventPayload } from '@shellgui/shared';
import type { SessionEventContext, SessionManager } from '../src/sessions/sessionManager.js';
import { runVerificationCommand, Supervisor, type CheckRunner } from '../src/supervisor.js';
import { VerifyStore } from '../src/verifyStore.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

class FakeManager {
  hooks = new Set<(ctx: SessionEventContext, event: StreamEventPayload) => void>();
  events: StreamEventPayload[] = [];
  followups: Array<{ text: string; source?: string }> = [];
  changes: string[] | undefined = ['changed.ts'];
  context: SessionEventContext = { sessionId: 's1', agent: 'opencode', cwd: '/', conversationId: 'c1', lastAssistantText: '', rewinding: false };
  addEventHook(hook: (ctx: SessionEventContext, event: StreamEventPayload) => void) { this.hooks.add(hook); return () => this.hooks.delete(hook); }
  emitSessionEvent(_id: string, event: StreamEventPayload) { this.events.push(event); }
  enqueueMessage(_id: string, text: string, _images?: undefined, source?: 'user' | 'supervisor') { this.followups.push({ text, source }); }
  getSupervisorContext() { return { cwd: this.context.cwd, projectCwd: this.context.cwd, agent: this.context.agent, rewinding: false, lastActivityAt: Date.now() }; }
  async getCompletedTurnChanges() { return this.changes; }
  emit(event: StreamEventPayload) { for (const hook of this.hooks) hook(this.context, event); }
}

async function setup(runCheck: CheckRunner, maxRetries = 3, agent: SessionEventContext['agent'] = 'opencode', watchdogMs?: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-supervisor-'));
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

async function flush() { await new Promise((resolve) => setTimeout(resolve, 40)); }

afterEach(() => vi.useRealTimers());

describe('Supervisor', () => {
  it('passes verification and skips a turn without file changes', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, durationMs: 1, outputTail: '' }));
    const f = await setup(run);
    try {
      f.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'passed' }));
      f.manager.events.length = 0;
      f.manager.changes = [];
      f.manager.emit({ type: 'turn_complete' });
      await flush();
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
      await flush();
      expect(f.manager.followups).toEqual([{
        source: 'supervisor',
        text: 'Verification failed (attempt 1/3):\n$ npm test (exit 1)\ntest failed\nFix the errors and keep the change minimal.',
      }]);
      f.manager.emit({ type: 'user_message', text: 'fix it', source: 'supervisor' });
      f.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'passed', attempt: 2 }));
      expect(f.notifications).toEqual(['Verification passed after retry']);
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }
  });

  it('gives up at the retry limit and on a low Claude quota', async () => {
    const limited = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'first error' }), 1);
    try {
      limited.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(limited.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'max_retries' }));
    } finally { limited.supervisor.dispose(); await fs.rm(limited.root, { recursive: true, force: true }); }

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-quota-'));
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
      await flush();
      expect(manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'quota_10_below_15' }));
    } finally { supervisor.dispose(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('gives up when a fix turn changes no files and when the retry watchdog expires', async () => {
    const noChanges = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'first failure' }));
    try {
      noChanges.manager.emit({ type: 'turn_complete' });
      await flush();
      noChanges.manager.changes = [];
      noChanges.manager.emit({ type: 'user_message', text: 'fix', source: 'supervisor' });
      noChanges.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(noChanges.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_no_file_changes' }));
    } finally { noChanges.supervisor.dispose(); await fs.rm(noChanges.root, { recursive: true, force: true }); }

    const watchdog = await setup(async () => ({ exitCode: 1, durationMs: 1, outputTail: 'wait for fix' }), 3, 'opencode', 10);
    try {
      watchdog.manager.emit({ type: 'turn_complete' });
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(watchdog.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_no_activity' }));
    } finally { watchdog.supervisor.dispose(); await fs.rm(watchdog.root, { recursive: true, force: true }); }
  });

  it('kills the whole verification process group when cancelled', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-kill-'));
    const pidFile = path.join(root, 'child.pid');
    const controller = new AbortController();
    try {
      const check = runVerificationCommand(`sleep 30 & echo $! > '${pidFile}'; wait`, root, controller.signal);
      let childPid = 0;
      for (let i = 0; i < 100 && !childPid; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        childPid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')) || 0;
      }
      expect(childPid).toBeGreaterThan(0);
      controller.abort();
      expect(await check).toMatchObject({ exitCode: 130 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(() => process.kill(childPid, 0)).toThrow();
    } finally { controller.abort(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('aborts a running check on Stop and ignores a turn while rewinding', async () => {
    let aborted = false;
    const f = await setup((_command, _cwd, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve({ exitCode: 130, durationMs: 1, outputTail: '' }); }, { once: true });
    }));
    try {
      f.manager.emit({ type: 'turn_complete' });
      await flush();
      f.supervisor.cancel('s1');
      await flush();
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
      await flush();
      f.manager.emit({ type: 'user_message', text: 'supervisor follow-up', source: 'supervisor' });
      f.manager.emit({ type: 'turn_complete' });
      await flush();
      expect(f.manager.events).toContainEqual(expect.objectContaining({ type: 'verification', phase: 'gave_up', reason: 'stall_repeated_failure' }));
    } finally { f.supervisor.dispose(); await fs.rm(f.root, { recursive: true, force: true }); }

    const g = await setup((_command, _cwd, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ exitCode: 130, durationMs: 1, outputTail: '' }), { once: true });
    }));
    try {
      g.manager.emit({ type: 'turn_complete' });
      await flush();
      g.manager.emit({ type: 'user_message', text: 'cancel now', source: 'user' });
      await flush();
      expect(g.manager.events).not.toContainEqual(expect.objectContaining({ type: 'verification', phase: 'failed' }));
    } finally { g.supervisor.dispose(); await fs.rm(g.root, { recursive: true, force: true }); }
  });
});
