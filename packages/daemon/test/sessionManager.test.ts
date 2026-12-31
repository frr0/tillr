import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { SequencedEvent, StreamEventPayload } from '@tillr/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { SessionBusyError, SessionManager, TooManySessionsError } from '../src/sessions/sessionManager.js';
import { CheckpointStore } from '../src/checkpoints.js';

class FakeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  spawnCalls: SpawnOptions[] = [];
  lastProcess: FakeProcess | null = null;

  buildArgs(): string[] {
    return [];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    this.spawnCalls.push(opts);
    const proc = new FakeProcess();
    this.lastProcess = proc;
    return proc;
  }
}

class FakeProcess implements AgentProcess {
  sentMessages: string[] = [];
  cancelled = false;
  killed = false;
  private eventCbs = new Set<(ev: StreamEventPayload) => void>();
  private exitCbs = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();

  emit(ev: StreamEventPayload) {
    for (const cb of this.eventCbs) cb(ev);
  }

  triggerExit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
    for (const cb of this.exitCbs) cb(code, signal);
  }

  sendUserMessage(text: string): void {
    this.sentMessages.push(text);
  }

  cancel(): void {
    this.cancelled = true;
  }

  kill(): void {
    this.killed = true;
  }

  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.eventCbs.add(cb);
  }

  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    this.exitCbs.add(cb);
  }
}

describe('SessionManager', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'helm-sm-')));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('rejects sends while an asynchronous rewind is restoring the workspace', async () => {
    let markStarted!: () => void;
    let unlock!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { unlock = resolve; });
    class PausedCheckpointStore extends CheckpointStore {
      override async list(_cwd: string, _key: string) {
        markStarted();
        await gate;
        return [];
      }
    }
    const adapter = new FakeAdapter();
    const manager = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { checkpoints: new PausedCheckpointStore() },
    );
    let rewind: Promise<unknown> | undefined;
    try {
      const session = await manager.createSession({ agent: 'codex', cwd: tmpDir });
      rewind = manager.rewindSession(session.sessionId, 1);
      await started;
      expect(() => manager.sendMessage(session.sessionId, 'racing send')).toThrow(SessionBusyError);
      unlock();
      expect(await rewind).toBeNull();
      expect(() => manager.sendMessage(session.sessionId, 'after rewind')).not.toThrow();
    } finally {
      unlock();
      await rewind?.catch(() => {});
      manager.shutdownAll();
    }
  });

  it('ignores a stale snapshot after a cancelled turn starts a newer turn', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
    await fs.writeFile(path.join(tmpDir, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-qm', 'initial'], { cwd: tmpDir });
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    let markFirstFinished!: () => void;
    let pendingSnapshot: ReturnType<CheckpointStore['snapshot']> | undefined;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstFinished = new Promise<void>((resolve) => { markFirstFinished = resolve; });
    class DelayedFirstSnapshotStore extends CheckpointStore {
      private calls = 0;
      override async snapshot(cwd: string, key: string, seq: number, label?: string, refSuffix?: string) {
        this.calls++;
        if (this.calls === 1) {
          markFirstStarted();
          await gate;
          pendingSnapshot = super.snapshot(cwd, key, seq, label, refSuffix);
          const result = await pendingSnapshot;
          markFirstFinished();
          return result;
        }
        return super.snapshot(cwd, key, seq, label, refSuffix);
      }
    }
    const adapter = new FakeAdapter();
    const store = new DelayedFirstSnapshotStore();
    const manager = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { checkpoints: store },
    );
    try {
      const session = await manager.createSession({ agent: 'claude', cwd: tmpDir });
      manager.sendMessage(session.sessionId, 'first');
      const firstProcess = adapter.lastProcess!;
      await firstStarted;
      expect(manager.cancelTurn(session.sessionId)).toBe(true);
      manager.sendMessage(session.sessionId, 'second');
      const secondProcess = adapter.lastProcess!;
      // Snapshots spawn several git processes, which can take over a second on Windows.
      for (let i = 0; i < 1000 && secondProcess.sentMessages.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(secondProcess.sentMessages).toEqual(['second']);
      releaseFirst();
      await firstFinished;
      await new Promise((resolve) => setTimeout(resolve, 10));
      secondProcess.emit({ type: 'turn_complete' });
      for (let i = 0; i < 1000 && (await store.list(tmpDir, `claude:${session.sessionId}`)).length > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await store.list(tmpDir, `claude:${session.sessionId}`)).toEqual([]);
      expect(firstProcess.sentMessages).toEqual([]);
    } finally {
      releaseFirst();
      await pendingSnapshot?.catch(() => {});
      manager.shutdownAll();
    }
  }, 30_000);

  it('derives Claude mode from the effective policy and preserves custom bypass rules', async () => {
    const adapter = new FakeAdapter();
    const registerSession = vi.fn((sessionId: string) => ({
      url: `http://127.0.0.1/${sessionId}`,
      token: `token-${sessionId}`,
    }));
    const customRules = [{ effect: 'deny' as const, command: 'rm -rf*' }];
    const sm = new SessionManager(
      { claude: adapter },
      {
        permissions: { preset: 'strict', rules: customRules },
        tillrMcp: { registerSession, unregisterSession: vi.fn(), cancelPending: vi.fn() },
      },
    );
    const explicitBypass = await sm.createSession({ agent: 'claude', cwd: tmpDir, permissionMode: 'bypassPermissions' });
    sm.sendMessage(explicitBypass.sessionId, 'hello');
    expect(adapter.spawnCalls[0].permissionMode).toBe('bypassPermissions');
    expect(registerSession).toHaveBeenLastCalledWith(explicitBypass.sessionId, {
      policy: { preset: 'bypass', rules: customRules },
      workspace: tmpDir,
    });

    const configuredAdapter = new FakeAdapter();
    const configuredBypassManager = new SessionManager(
      { claude: configuredAdapter },
      {
        permissions: { preset: 'bypass' },
        tillrMcp: { registerSession, unregisterSession: vi.fn(), cancelPending: vi.fn() },
      },
    );
    const configuredBypass = await configuredBypassManager.createSession({ agent: 'claude', cwd: tmpDir });
    configuredBypassManager.sendMessage(configuredBypass.sessionId, 'hello');
    expect(configuredAdapter.spawnCalls[0].permissionMode).toBe('bypassPermissions');
    sm.shutdownAll();
    configuredBypassManager.shutdownAll();
  });

  it('passes helm MCP to Claude, Codex, OpenCode, and agy sessions', async () => {
    const adapter = new FakeAdapter();
    const registerSession = vi.fn((sessionId: string) => ({
      url: `http://127.0.0.1/${sessionId}`,
      token: `token-${sessionId}`,
    }));
    const sm = new SessionManager(
      { claude: adapter, codex: adapter, opencode: adapter, agy: adapter },
      { tillrMcp: { registerSession, unregisterSession: vi.fn(), cancelPending: vi.fn() } },
    );
    const sessions = [];
    for (const agent of ['claude', 'codex', 'opencode', 'agy'] as const) {
      const session = await sm.createSession({ agent, cwd: tmpDir });
      sessions.push(session);
      sm.sendMessage(session.sessionId, 'hello');
    }

    expect(adapter.spawnCalls.map((opts) => opts.tillrMcp)).toEqual([
      { sessionId: sessions[0].sessionId, url: `http://127.0.0.1/${sessions[0].sessionId}`, token: `token-${sessions[0].sessionId}` },
      { sessionId: sessions[1].sessionId, url: `http://127.0.0.1/${sessions[1].sessionId}`, token: `token-${sessions[1].sessionId}` },
      { sessionId: sessions[2].sessionId, url: `http://127.0.0.1/${sessions[2].sessionId}`, token: `token-${sessions[2].sessionId}` },
      { sessionId: sessions[3].sessionId, url: `http://127.0.0.1/${sessions[3].sessionId}`, token: `token-${sessions[3].sessionId}` },
    ]);
    expect(registerSession).toHaveBeenCalledTimes(4);
    sm.shutdownAll();
  });

  it('assigns monotonic seq numbers and replays only events > sinceSeq on reconnect', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });

    const session = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const received: SequencedEvent[] = [];
    const unsub = sm.subscribe(session.sessionId, 0, (ev) => received.push(ev));

    sm.sendMessage(session.sessionId, 'hi');
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'A' });
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'B' });
    adapter.lastProcess!.emit({ type: 'turn_complete', conversationId: 'conv-99' });

    unsub();
    expect(received.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(received[0].event).toEqual({ type: 'user_message', text: 'hi' });

    const replayed: SequencedEvent[] = [];
    const unsub2 = sm.subscribe(session.sessionId, 2, (ev) => replayed.push(ev));
    unsub2();
    expect(replayed.map((e) => e.seq)).toEqual([4, 5]);
    expect(replayed[0].event).toEqual({ type: 'text_delta', text: 'AB' });

    // Re-attaching after turn completes returns resumeFromSeq === latestSeq so history is not duplicated
    const reattachedIdle = await sm.createSession({
      agent: 'claude',
      cwd: tmpDir,
      conversationId: 'conv-99',
    });
    expect(reattachedIdle.sessionId).toBe(session.sessionId);
    expect(reattachedIdle.latestSeq).toBe(5);
    expect(reattachedIdle.resumeFromSeq).toBe(5);
  });

  it('cancels a running turn, escalates to kill if hung, and respawns with conversationId on next message', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter }, { cancelGraceMs: 20 });

    const session = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(session.sessionId, 'long task');
    const firstProc = adapter.lastProcess!;
    firstProc.emit({ type: 'session_started', sessionId: 'conv-7', conversationId: 'conv-7' });

    expect(sm.cancelTurn(session.sessionId)).toBe(true);
    expect(firstProc.cancelled).toBe(true);

    // Re-attaching to the same conversationId returns the existing session instead of spawning a duplicate
    const reattached = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-7' });
    expect(reattached.sessionId).toBe(session.sessionId);

    // Sending a follow-up message immediately (even before old proc finishes exiting) spawns a fresh process with conversationId
    sm.sendMessage(session.sessionId, 'follow up');
    expect(adapter.spawnCalls).toHaveLength(2);
    expect(adapter.spawnCalls[1].conversationId).toBe('conv-7');
    expect(adapter.lastProcess!.sentMessages).toEqual(['follow up']);

    await new Promise((r) => setTimeout(r, 40));
    expect(firstProc.killed).toBe(true);
    sm.shutdownAll();
  });

  it('force-kills every hung process when turns are cancelled in quick succession', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter }, { cancelGraceMs: 20 });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });

    sm.sendMessage(sessionId, 'first');
    const first = adapter.lastProcess!;
    sm.cancelTurn(sessionId);
    sm.sendMessage(sessionId, 'second');
    const second = adapter.lastProcess!;
    sm.cancelTurn(sessionId);
    second.triggerExit();

    await new Promise((r) => setTimeout(r, 40));
    expect(first.killed).toBe(true);
    expect(second.killed).toBe(false);
    sm.shutdownAll();
  });

  it('force-kills cancelled processes still pending at shutdown', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter }, { cancelGraceMs: 10_000 });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(sessionId, 'task');
    sm.cancelTurn(sessionId);
    sm.shutdownAll();
    expect(adapter.lastProcess!.killed).toBe(true);
  });

  it('notifies session-removed hooks on prune and reports unavailable change tracking', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { idleTtlMs: 1000 },
    );
    const removed: string[] = [];
    sm.addSessionRemovedHook((id) => removed.push(id));
    const s1 = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    expect(await sm.getCompletedTurnChanges(s1.sessionId)).toBeUndefined();
    sm.pruneIdleSessions(Date.now() + 2000);
    expect(removed).toEqual([s1.sessionId]);
  });

  it('prunes expired idle sessions and enforces maxRunningProcesses', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { idleTtlMs: 1000, maxSessions: 2, maxRunningProcesses: 1 },
    );

    const s1 = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const s2 = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    expect(sm.getSessionCount()).toBe(2);

    // Pruning in the future removes idle detached sessions
    expect(sm.pruneIdleSessions(Date.now() + 2000)).toBe(2);
    expect(sm.getSessionCount()).toBe(0);

    // Enforces maxRunningProcesses
    const a = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const b = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(a.sessionId, 'first');
    expect(() => sm.sendMessage(b.sessionId, 'second')).toThrow(TooManySessionsError);

    void s1;
    void s2;
    sm.shutdownAll();
  });

  it('evicts the idle agent process when the process limit is reached', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { maxRunningProcesses: 1 },
    );
    const a = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const b = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(a.sessionId, 'first');
    const procA = adapter.lastProcess!;
    procA.emit({ type: 'session_started', conversationId: 'conv-a' });
    procA.emit({ type: 'turn_complete', conversationId: 'conv-a' });

    expect(() => sm.sendMessage(b.sessionId, 'second')).not.toThrow();
    expect(procA.killed).toBe(true);
    const procB = adapter.lastProcess!;
    expect(procB).not.toBe(procA);

    // The evicted session respawns with resume once its slot is free again.
    procB.emit({ type: 'turn_complete' });
    sm.sendMessage(a.sessionId, 'third');
    expect(procB.killed).toBe(true);
    expect(adapter.spawnCalls[adapter.spawnCalls.length - 1].conversationId).toBe('conv-a');
    sm.shutdownAll();
  });

  it('never evicts a running agent process at the limit', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { maxRunningProcesses: 1 },
    );
    const a = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const b = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(a.sessionId, 'first');
    const procA = adapter.lastProcess!;
    expect(() => sm.sendMessage(b.sessionId, 'second')).toThrow(TooManySessionsError);
    expect(procA.killed).toBe(false);
    sm.shutdownAll();
  });

  it('applies model and Chrome changes by respawning with the same conversation', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const received: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => received.push(ev));

    sm.sendMessage(sessionId, 'first');
    const oldProc = adapter.lastProcess!;
    expect(() => sm.updateSession(sessionId, { model: 'haiku' })).toThrow(SessionBusyError);
    oldProc.emit({ type: 'turn_complete', conversationId: 'conv-1' });

    // A no-op update keeps the process alive
    sm.updateSession(sessionId, { chrome: false });
    expect(oldProc.killed).toBe(false);

    expect(sm.updateSession(sessionId, { model: 'haiku' })).toMatchObject({ model: 'haiku', chrome: false });
    expect(sm.updateSession(sessionId, { chrome: true })).toMatchObject({ model: 'haiku', chrome: true });
    expect(oldProc.killed).toBe(true);

    sm.sendMessage(sessionId, 'second');
    expect(adapter.spawnCalls[1]).toMatchObject({
      conversationId: 'conv-1',
      model: 'haiku',
      chrome: true,
    });

    // The replaced process exiting late neither shows an error nor ends the new turn
    const count = received.length;
    oldProc.emit({ type: 'error', message: 'claude exited with code 143' });
    oldProc.triggerExit(143);
    expect(received).toHaveLength(count);
    expect(sm.getActiveConversationIds().has('conv-1')).toBe(true);

    const reattached = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
    expect(reattached).toMatchObject({ sessionId, model: 'haiku', chrome: true });
    adapter.lastProcess!.emit({ type: 'turn_complete', conversationId: 'conv-1' });
    expect(sm.updateSession(sessionId, { model: null }).model).toBeUndefined();
    sm.shutdownAll();
  });

  it('keeps the whole running turn in the replay buffer, up to the hard cap', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { maxBufferSize: 10, maxTurnBufferSize: 100 },
    );
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    sm.sendMessage(sessionId, 'old turn');
    adapter.lastProcess!.emit({ type: 'turn_complete' });
    sm.sendMessage(sessionId, 'long turn');
    for (let i = 0; i < 50; i++) {
      adapter.lastProcess!.emit({ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} });
    }

    const seen: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => seen.push(ev));
    expect(seen.some((e) => e.event.type === 'user_message' && e.event.text === 'old turn')).toBe(false);
    expect(seen[0].event).toEqual({ type: 'user_message', text: 'long turn' });
    expect(seen.filter((e) => e.event.type === 'tool_use')).toHaveLength(50);

    for (let i = 0; i < 100; i++) {
      adapter.lastProcess!.emit({ type: 'tool_use', id: `c${i}`, name: 'Read', input: {} });
    }
    const capped: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => capped.push(ev));
    expect(capped).toHaveLength(100);
    sm.shutdownAll();
  });

  it('coalesces consecutive text_delta and thinking_delta runs without replay gaps', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { maxBufferSize: 20, maxTurnBufferSize: 20 },
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(sessionId, 'long stream');

      let expectedThinking = '';
      for (let i = 0; i < 500; i++) {
        const chunk = `h${i},`;
        expectedThinking += chunk;
        adapter.lastProcess!.emit({ type: 'thinking_delta', text: chunk });
      }
      let expectedText = '';
      for (let i = 0; i < 500; i++) {
        const chunk = `t${i},`;
        expectedText += chunk;
        adapter.lastProcess!.emit({ type: 'text_delta', text: chunk });
      }
      adapter.lastProcess!.emit({ type: 'turn_complete' });

      const replayed: SequencedEvent[] = [];
      sm.subscribe(sessionId, 0, (ev) => replayed.push(ev));

      expect(warnSpy).not.toHaveBeenCalled();
      expect(replayed.map((e) => e.event.type)).toEqual([
        'user_message',
        'status_change',
        'thinking_delta',
        'text_delta',
        'turn_complete',
      ]);
      expect(replayed[2].event).toEqual({ type: 'thinking_delta', text: expectedThinking });
      expect(replayed[3].event).toEqual({ type: 'text_delta', text: expectedText });
      sm.shutdownAll();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('replays only the unseen suffix when reconnecting mid-run and nothing at latestSeq', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const live: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => live.push(ev));

    sm.sendMessage(sessionId, 'hi'); // seq 1=user_message, 2=status_change
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'ab' }); // seq 3
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'cd' }); // seq 4
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'ef' }); // seq 5
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'gh' }); // seq 6

    // Live listener received individual unmutated delta events
    expect(live.slice(2).map((e) => e.event)).toEqual([
      { type: 'text_delta', text: 'ab' },
      { type: 'text_delta', text: 'cd' },
      { type: 'text_delta', text: 'ef' },
      { type: 'text_delta', text: 'gh' },
    ]);

    // Reconnect after seq 3: should get only 'cdefgh' with seq 6
    const from3: SequencedEvent[] = [];
    sm.subscribe(sessionId, 3, (ev) => from3.push(ev));
    expect(from3).toHaveLength(1);
    expect(from3[0].seq).toBe(6);
    expect(from3[0].event).toEqual({ type: 'text_delta', text: 'cdefgh' });

    // Reconnect after seq 4: should get only 'efgh' with seq 6
    const from4: SequencedEvent[] = [];
    sm.subscribe(sessionId, 4, (ev) => from4.push(ev));
    expect(from4).toHaveLength(1);
    expect(from4[0].seq).toBe(6);
    expect(from4[0].event).toEqual({ type: 'text_delta', text: 'efgh' });

    // Reconnect at lastSeq (6): replays nothing
    const from6: SequencedEvent[] = [];
    sm.subscribe(sessionId, 6, (ev) => from6.push(ev));
    expect(from6).toEqual([]);
    sm.shutdownAll();
  });

  it('does not coalesce across different delta types, tool_use, or turn boundaries', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });

    sm.sendMessage(sessionId, 'turn 1');
    adapter.lastProcess!.emit({ type: 'thinking_delta', text: 'T1' });
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'A1' });
    adapter.lastProcess!.emit({ type: 'tool_use', id: 'tu-1', name: 'bash', input: { cmd: 'ls' } });
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'A2' });
    adapter.lastProcess!.emit({ type: 'turn_complete' });

    sm.sendMessage(sessionId, 'turn 2');
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'B1' });
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'B2' });

    const replayed: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => replayed.push(ev));
    expect(replayed.map((e) => e.event.type)).toEqual([
      'user_message',
      'status_change',
      'thinking_delta',
      'text_delta',
      'tool_use',
      'text_delta',
      'turn_complete',
      'user_message',
      'status_change',
      'text_delta',
    ]);
    expect(replayed[2].event).toEqual({ type: 'thinking_delta', text: 'T1' });
    expect(replayed[3].event).toEqual({ type: 'text_delta', text: 'A1' });
    expect(replayed[5].event).toEqual({ type: 'text_delta', text: 'A2' });
    expect(replayed[9].event).toEqual({ type: 'text_delta', text: 'B1B2' });
    sm.shutdownAll();
  });

  it('warns on unexpected turn_complete, idle content events, and sendMessage while running', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(sessionId, 'first');
      const proc = adapter.lastProcess!;

      // sendMessage while still running
      sm.sendMessage(sessionId, 'second');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('user_message sent while turn is still running'),
      );

      proc.emit({ type: 'turn_complete' });
      warnSpy.mockClear();

      // unexpected turn_complete while idle
      proc.emit({ type: 'turn_complete' });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unexpected turn_complete while status=idle'),
      );

      // unexpected content delta while idle
      proc.emit({ type: 'text_delta', text: 'stray' });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unexpected text_delta while status=idle'),
      );

      proc.emit({ type: 'thinking_delta', text: 'stray' });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unexpected thinking_delta while status=idle'),
      );

      proc.emit({ type: 'tool_use', id: 'tu-idle', name: 'bash', input: {} });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unexpected tool_use while status=idle'),
      );

      proc.emit({ type: 'user_message', text: 'echo' });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('unexpected user_message from adapter'),
      );

      sm.shutdownAll();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('syncs queued messages across clients and auto-dispatches on turn_complete', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({
      agent: 'claude',
      cwd: tmpDir,
      conversationId: 'conv-queue-1',
    });

    const received: SequencedEvent[] = [];
    sm.subscribe(sessionId, 0, (ev) => received.push(ev));

    // When idle, enqueueMessage sends immediately
    const first = sm.enqueueMessage(sessionId, 'first prompt');
    expect(first.queued).toBe(false);
    expect(first.queue).toEqual([]);
    expect(adapter.lastProcess!.sentMessages).toEqual(['first prompt']);

    // While running, enqueueMessage queues and broadcasts queue_updated
    const q1 = sm.enqueueMessage(sessionId, 'queued one');
    const q2 = sm.enqueueMessage(sessionId, 'queued two');
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);
    expect(q2.queue.map((q) => q.text)).toEqual(['queued one', 'queued two']);

    // Re-attaching from another client (e.g. APK or Desktop) sees the current queue
    const reattached = await sm.createSession({
      agent: 'claude',
      cwd: tmpDir,
      conversationId: 'conv-queue-1',
    });
    expect(reattached.queuedMessages?.map((q) => q.text)).toEqual(['queued one', 'queued two']);

    // Removing an item broadcasts updated queue
    const rem = sm.removeQueuedMessage(sessionId, q1.item!.id);
    expect(rem.removed).toBe(true);
    expect(rem.queue.map((q) => q.text)).toEqual(['queued two']);

    // Completing the turn auto-dispatches the remaining queued item
    adapter.lastProcess!.emit({ type: 'turn_complete' });
    expect(adapter.lastProcess!.sentMessages).toEqual(['first prompt', 'queued two']);
    const queueEvents = received.filter((e) => e.event.type === 'queue_updated');
    const lastQueueEv = queueEvents[queueEvents.length - 1];
    expect(lastQueueEv.event.type === 'queue_updated' && lastQueueEv.event.queue).toEqual([]);
    sm.shutdownAll();
  });

  it('interruptAndSendNow cancels the running turn and sends the next queued message immediately', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });

    sm.sendMessage(sessionId, 'slow turn');
    const firstProc = adapter.lastProcess!;
    sm.enqueueMessage(sessionId, 'urgent follow-up');

    const res = sm.interruptAndSendNow(sessionId);
    expect(res.sent).toBe(true);
    expect(res.queue).toEqual([]);
    expect(firstProc.cancelled).toBe(true);
    expect(adapter.lastProcess).not.toBe(firstProc);
    expect(adapter.lastProcess!.sentMessages).toEqual(['urgent follow-up']);
    sm.shutdownAll();
  });

  it('dispatches queued messages instead of deadlocking when enqueueing after cancelTurn', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });

    sm.sendMessage(sessionId, 'initial turn');
    sm.enqueueMessage(sessionId, 'queued before cancel');

    // Stopping the turn leaves the session idle with a non-empty queue.
    expect(sm.cancelTurn(sessionId)).toBe(true);

    // Enqueueing another message while idle must dispatch the head of the queue immediately.
    const res = sm.enqueueMessage(sessionId, 'queued after cancel');
    expect(res.queued).toBe(true);
    expect(res.queue.map((q) => q.text)).toEqual(['queued after cancel']);
    expect(adapter.lastProcess!.sentMessages).toEqual(['queued before cancel']);

    // When that turn completes, the newly enqueued item auto-dispatches.
    adapter.lastProcess!.emit({ type: 'turn_complete' });
    expect(adapter.lastProcess!.sentMessages).toEqual([
      'queued before cancel',
      'queued after cancel',
    ]);
    sm.shutdownAll();
  });

  it('restores dequeued item and broadcasts queue_updated if interruptAndSendNow fails', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter }, { maxRunningProcesses: 1 });
    const s1 = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const s2 = await sm.createSession({ agent: 'claude', cwd: tmpDir });

    // Start s1, queue an item, then stop it so s1 is idle with a queued item and no process.
    sm.sendMessage(s1.sessionId, 'turn 1');
    sm.enqueueMessage(s1.sessionId, 'precious queued item');
    sm.cancelTurn(s1.sessionId);

    // Occupy the single process slot with s2.
    sm.sendMessage(s2.sessionId, 'other session');

    const events: SequencedEvent[] = [];
    sm.subscribe(s1.sessionId, 0, (ev) => events.push(ev));

    // interruptAndSendNow on s1 must fail with TooManySessionsError and restore the queued item.
    expect(() => sm.interruptAndSendNow(s1.sessionId)).toThrow(/maximum concurrent/i);

    const queueEvents = events.filter((e) => e.event.type === 'queue_updated');
    const lastQueueEv = queueEvents[queueEvents.length - 1];
    expect(
      lastQueueEv.event.type === 'queue_updated' && lastQueueEv.event.queue.map((q) => q.text),
    ).toEqual(['precious queued item']);
    sm.shutdownAll();
  });

  it('goes back to running when the agent resumes by itself after turn_complete', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter });
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const received: StreamEventPayload[] = [];
    sm.subscribe(sessionId, 0, (ev) => received.push(ev.event));

    sm.sendMessage(sessionId, 'start a background task');
    const proc = adapter.lastProcess!;
    proc.emit({ type: 'status_change', status: 'running' });
    // Already running: the duplicate is not forwarded.
    expect(received.filter((e) => e.type === 'status_change')).toHaveLength(1);
    proc.emit({ type: 'turn_complete', conversationId: 'conv-bg' });

    proc.emit({ type: 'status_change', status: 'running' });
    proc.emit({ type: 'text_delta', text: 'task done' });
    expect(received.slice(-2)).toEqual([
      { type: 'status_change', status: 'running' },
      { type: 'text_delta', text: 'task done' },
    ]);

    // A client opening it now replays from the last user message.
    const reattached = await sm.createSession({
      agent: 'claude',
      cwd: tmpDir,
      conversationId: 'conv-bg',
    });
    expect(reattached).toMatchObject({ status: 'running', resumeFromSeq: 0 });

    // Messages sent meanwhile wait for the turn to end.
    expect(sm.enqueueMessage(sessionId, 'next').queued).toBe(true);
    proc.emit({ type: 'turn_complete' });
    expect(proc.sentMessages).toEqual(['start a background task', 'next']);
    sm.shutdownAll();
  });

  describe('subagents', () => {
    const agent = (id: string, status: 'running' | 'done' = 'running', activity?: string) => ({
      id,
      name: `Agent ${id}`,
      status,
      startedAt: '2026-01-01T00:00:00.000Z',
      ...(activity ? { activity } : {}),
    });

    async function setup(opts: ConstructorParameters<typeof SessionManager>[1] = {}) {
      const adapter = new FakeAdapter();
      const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter }, opts);
      const session = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(session.sessionId, 'go');
      const proc = adapter.lastProcess!;
      proc.emit({ type: 'session_started', sessionId: 'conv-1', conversationId: 'conv-1' });
      return { adapter, sm, session, proc };
    }

    it('replays only the latest list and returns it when re-attaching', async () => {
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [agent('a')] });
      proc.emit({ type: 'text_delta', text: 'hi' });
      proc.emit({ type: 'subagents_updated', subagents: [agent('a', 'running', 'busy')] });

      const replayed: SequencedEvent[] = [];
      sm.subscribe(session.sessionId, 0, (ev) => replayed.push(ev));
      const lists = replayed.filter((e) => e.event.type === 'subagents_updated');
      expect(lists).toHaveLength(1);
      expect(lists[0].event).toMatchObject({ subagents: [{ id: 'a', activity: 'busy' }] });
      const seqs = replayed.map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

      const again = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      expect(again.subagents).toMatchObject([{ id: 'a', activity: 'busy' }]);
      sm.shutdownAll();
    });

    it('does not let progress updates evict chat history', async () => {
      const { sm, session, proc } = await setup({ maxBufferSize: 8, maxTurnBufferSize: 8 });
      proc.emit({ type: 'tool_use', id: 't1', name: 'Bash', input: {} });
      for (let i = 0; i < 50; i++) {
        proc.emit({ type: 'subagents_updated', subagents: [agent('a', 'running', `step ${i}`)] });
      }
      const replayed: SequencedEvent[] = [];
      sm.subscribe(session.sessionId, 0, (ev) => replayed.push(ev));
      expect(replayed.map((e) => e.event.type)).toEqual(['user_message', 'status_change', 'session_started', 'tool_use', 'subagents_updated']);
      expect(replayed.at(-1)!.seq).toBe(54);
      sm.shutdownAll();
    });

    it('clears the list when the process exits and counts running agents per conversation', async () => {
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [agent('a'), agent('b'), agent('c', 'done')] });
      expect(sm.getRunningSubagentCounts().get('conv-1')).toBe(2);

      const seen: StreamEventPayload[] = [];
      sm.subscribe(session.sessionId, 999, (ev) => seen.push(ev.event));
      proc.triggerExit(0);
      expect(seen).toContainEqual({ type: 'subagents_updated', subagents: [] });
      expect(sm.getRunningSubagentCounts().size).toBe(0);
      const again = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      expect(again.subagents).toEqual([]);

      // Already empty: no further event.
      seen.length = 0;
      proc.triggerExit(0);
      expect(seen).toEqual([]);
      sm.shutdownAll();
    });

    it('clears the list when the turn is cancelled', async () => {
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [agent('a')] });
      const seen: StreamEventPayload[] = [];
      sm.subscribe(session.sessionId, 999, (ev) => seen.push(ev.event));
      sm.cancelTurn(session.sessionId);
      expect(seen[0]).toEqual({ type: 'subagents_updated', subagents: [] });
      sm.shutdownAll();
    });

    it('keeps finished delegations across agent updates and prunes them on the next user turn', async () => {
      const { sm, session, proc } = await setup();
      sm.updateExternalSubagent(session.sessionId, 'del-1', {
        id: 'del-1',
        name: 'Fix tests',
        kind: 'delegation',
        engine: 'claude',
        branch: 'helm/delegate-del-1',
        status: 'running',
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(sm.getRunningSubagentCounts().get('conv-1')).toBe(1);

      sm.updateExternalSubagent(session.sessionId, 'del-1', {
        id: 'del-1',
        name: 'Fix tests',
        kind: 'delegation',
        engine: 'claude',
        branch: 'helm/delegate-del-1',
        status: 'done',
        changedFiles: ['a.ts'],
        summary: 'All green',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:01:00.000Z',
      });
      expect(sm.getRunningSubagentCounts().size).toBe(0);

      // Process-owned updates preserve finished external delegations.
      proc.emit({ type: 'subagents_updated', subagents: [agent('sub-run', 'running')] });
      const again = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      expect(again.subagents).toMatchObject([
        { id: 'sub-run', status: 'running' },
        { id: 'del-1', kind: 'delegation', engine: 'claude', status: 'done', changedFiles: ['a.ts'], summary: 'All green' },
      ]);

      // Next user turn prunes completed entries and preserves running ones.
      const seen: StreamEventPayload[] = [];
      sm.subscribe(session.sessionId, 999, (ev) => seen.push(ev.event));
      sm.sendMessage(session.sessionId, 'next prompt');
      expect(seen.find((e) => e.type === 'subagents_updated')).toMatchObject({
        type: 'subagents_updated',
        subagents: [{ id: 'sub-run', status: 'running' }],
      });
      sm.shutdownAll();
    });

    it('excludes background tasks from running subagent counts and allows evicting idle sessions with them', async () => {
      const { adapter, sm, proc } = await setup({ maxRunningProcesses: 1 });
      proc.emit({
        type: 'subagents_updated',
        subagents: [
          { ...agent('bg-1', 'running', 'dev server'), kind: 'background' as const },
        ],
      });
      expect(sm.getRunningSubagentCounts().size).toBe(0);

      // End the turn so the session is idle while the background shell stays running.
      proc.emit({ type: 'turn_complete' });
      const second = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(second.sessionId, 'second');
      expect(adapter.lastProcess).not.toBe(proc);
      expect(proc.killed).toBe(true);
      sm.shutdownAll();
    });

    const background = (id: string, status: 'running' | 'done' = 'running') => ({
      ...agent(id, status),
      kind: 'background' as const,
    });
    const stopped = { status: 'error', activity: 'Stopped: the agent process ended', error: 'Stopped: the agent process ended', endedAt: expect.any(String) };
    const reattach = (sm: SessionManager) => sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });

    it('counts running background tasks per conversation', async () => {
      const { sm, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [background('a'), background('b', 'done'), agent('c')] });
      expect([...sm.getBackgroundTaskCounts()]).toEqual([['conv-1', 1]]);
      sm.shutdownAll();
    });

    it('reports to a handoff the running tasks, even old ones, and the ones already stopped', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { sm, session, proc } = await setup();
      const id = session.sessionId;
      const old = { ...background('a'), startedAt: new Date(Date.now() - 60 * 60_000).toISOString() };
      proc.emit({ type: 'subagents_updated', subagents: [old, background('b', 'done')] });
      expect(sm.getHandoffActivity(id)).toMatchObject({ turnRunning: true, busy: true });
      proc.emit({ type: 'turn_complete' });
      expect(sm.hasPendingWork(id)).toBe(false);
      expect(sm.getHandoffActivity(id)).toMatchObject({ turnRunning: false, busy: true, running: [{ id: 'a' }], stopped: [] });
      expect(sm.retireSessionProcess(id)).toBe(false);
      sm.cancelTurn(id);
      expect(sm.getHandoffActivity(id)).toMatchObject({ turnRunning: false, busy: false, running: [], stopped: [{ id: 'a' }] });
      warn.mockRestore();
      sm.shutdownAll();
    });

    it('evicts a session without background tasks before an older one that has them', async () => {
      const { adapter, sm, proc } = await setup({ maxRunningProcesses: 2 });
      proc.emit({ type: 'subagents_updated', subagents: [background('a')] });
      proc.emit({ type: 'turn_complete' });
      const second = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(second.sessionId, 'second');
      const secondProc = adapter.lastProcess!;
      secondProc.emit({ type: 'turn_complete' });
      const third = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(third.sessionId, 'third');
      expect(secondProc.killed).toBe(true);
      expect(proc.killed).toBe(false);
      sm.shutdownAll();
    });

    it('keeps killed background tasks as stopped after a settings change, until the next turn', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [background('a'), background('b', 'done'), agent('c')] });
      proc.emit({ type: 'turn_complete' });
      sm.updateSession(session.sessionId, { model: 'haiku' });

      expect((await reattach(sm)).subagents).toMatchObject([{ id: 'a', ...stopped }]);
      expect(sm.getBackgroundTaskCounts().size).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        `[sessions] ${session.sessionId}: settings changed, killed 1 running background task(s)`,
      );

      sm.sendMessage(session.sessionId, 'next');
      expect((await reattach(sm)).subagents).toEqual([]);
      warn.mockRestore();
      sm.shutdownAll();
    });

    it('keeps background tasks as stopped when the process empties its list and exits', async () => {
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [background('a')] });
      proc.emit({ type: 'turn_complete' });
      // The real adapter clears its tracker before reporting the exit.
      proc.emit({ type: 'subagents_updated', subagents: [] });
      proc.triggerExit(1);
      expect((await reattach(sm)).subagents).toMatchObject([{ id: 'a', ...stopped }]);

      sm.sendMessage(session.sessionId, 'next');
      expect((await reattach(sm)).subagents).toEqual([]);
      sm.shutdownAll();
    });

    it('keeps stopped entries across a cancel followed by the exit', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { sm, session, proc } = await setup();
      proc.emit({ type: 'subagents_updated', subagents: [background('a')] });
      sm.cancelTurn(session.sessionId);
      proc.triggerExit(0);
      expect((await reattach(sm)).subagents).toMatchObject([{ id: 'a', ...stopped }]);
      expect(warn).toHaveBeenCalledWith(
        `[sessions] ${session.sessionId}: turn cancelled, killed 1 running background task(s)`,
      );
      warn.mockRestore();
      sm.shutdownAll();
    });
  });

  describe('requireApprovals', () => {
    const make = () => {
      const adapter = new FakeAdapter();
      const sm = new SessionManager(
        { claude: adapter, native: adapter, agy: adapter, opencode: adapter, codex: adapter, copilot: adapter, kimi: adapter, grok: adapter, mistral: adapter },
        { permissions: { preset: 'bypass' } },
      );
      return { adapter, sm };
    };
    const lastSpawn = (adapter: FakeAdapter) => adapter.spawnCalls[adapter.spawnCalls.length - 1];

    it('turns a bypass preset or permission mode into standard', async () => {
      const { adapter, sm } = make();
      for (const agent of ['claude', 'native'] as const) {
        for (const permissionMode of [undefined, 'bypassPermissions'] as const) {
          const s = await sm.createSession({ agent, cwd: tmpDir, permissionMode, requireApprovals: true });
          sm.sendMessage(s.sessionId, 'hi');
          expect(lastSpawn(adapter).permissionPolicy?.preset).toBe('standard');
          expect(lastSpawn(adapter).permissionMode).toBeUndefined();
        }
      }
      sm.shutdownAll();
    });

    it('forces plan mode on agents that cannot ask for approval', async () => {
      const { adapter, sm } = make();
      for (const agent of ['agy', 'codex', 'opencode', 'copilot', 'kimi', 'grok', 'mistral'] as const) {
        const s = await sm.createSession({ agent, cwd: tmpDir, permissionMode: 'bypassPermissions', requireApprovals: true });
        sm.sendMessage(s.sessionId, 'hi');
        expect(lastSpawn(adapter).permissionMode).toBe('plan');
        expect(lastSpawn(adapter).permissionPolicy?.preset).toBe('standard');
      }
      sm.shutdownAll();
    });

    it('applies to an idle session on reattach and stays sticky', async () => {
      const { adapter, sm } = make();
      const s = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      sm.sendMessage(s.sessionId, 'hi');
      const first = adapter.lastProcess!;
      expect(lastSpawn(adapter).permissionMode).toBe('bypassPermissions');
      first.emit({ type: 'turn_complete' });
      const again = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1', requireApprovals: true });
      expect(again.sessionId).toBe(s.sessionId);
      expect(first.killed).toBe(true);
      await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      sm.sendMessage(s.sessionId, 'again');
      expect(lastSpawn(adapter).permissionMode).toBeUndefined();
      expect(lastSpawn(adapter).permissionPolicy?.preset).toBe('standard');
      sm.shutdownAll();
    });

    it('never gives a new message to an unrestricted process of a running turn', async () => {
      const { adapter, sm } = make();
      const s = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-2' });
      sm.sendMessage(s.sessionId, 'hi');
      const first = adapter.lastProcess!;
      await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-2', requireApprovals: true });
      expect(first.killed).toBe(false);
      expect(() => sm.sendMessage(s.sessionId, 'now')).toThrow(SessionBusyError);
      sm.enqueueMessage(s.sessionId, 'queued');
      first.emit({ type: 'turn_complete' });
      expect(first.killed).toBe(true);
      expect(first.sentMessages).toEqual(['hi']);
      expect(adapter.lastProcess!.sentMessages).toEqual(['queued']);
      expect(lastSpawn(adapter).permissionPolicy?.preset).toBe('standard');
      sm.shutdownAll();
    });

    it('is inherited by handoffs and delegated children', async () => {
      const { adapter, sm } = make();
      const s = await sm.createSession({ agent: 'claude', cwd: tmpDir, requireApprovals: true });
      expect(sm.getHandoffInfo(s.sessionId).requireApprovals).toBe(true);
      expect(sm.getSessionPermissions(s.sessionId, 'codex')).toMatchObject({
        permissionMode: 'plan', permissionPolicy: { preset: 'standard' },
      });
      expect(sm.getSessionPermissions(s.sessionId, 'claude')?.permissionPolicy.preset).toBe('standard');
      const next = await sm.createSession({ agent: 'agy', cwd: tmpDir, handoffFromSessionId: s.sessionId });
      sm.sendMessage(next.sessionId, 'continue');
      expect(lastSpawn(adapter).permissionMode).toBe('plan');
      sm.shutdownAll();
    });
  });

  describe('effort changes while a turn is running', () => {
    async function running(effort: 'low' | 'high' = 'low') {
      const adapter = new FakeAdapter();
      const sm = new SessionManager({ claude: adapter, agy: adapter, opencode: adapter, codex: adapter });
      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir, effort });
      const events: StreamEventPayload[] = [];
      sm.subscribe(sessionId, 0, (ev) => events.push(ev.event));
      sm.sendMessage(sessionId, 'first');
      const proc = adapter.lastProcess!;
      const settings = () => events.filter((e) => e.type === 'session_settings');
      const finish = () => proc.emit({ type: 'turn_complete', conversationId: 'conv-1' });
      return { adapter, sm, sessionId, proc, events, settings, finish };
    }
    const lastEffort = (adapter: FakeAdapter) => adapter.spawnCalls[adapter.spawnCalls.length - 1].effort;

    it('stores the effort at once without touching the running process', async () => {
      const { sm, sessionId, proc, settings } = await running();
      expect(sm.updateSession(sessionId, { effort: 'high' })).toMatchObject({ effort: 'high', effortPending: true });
      expect(proc.killed).toBe(false);
      expect(proc.cancelled).toBe(false);
      expect(sm.getLaunchSettings(sessionId).effort).toBe('high');
      expect(settings()).toEqual([{ type: 'session_settings', effort: 'high', effortPending: true }]);
      const fresh = await sm.createSession({ agent: 'claude', cwd: tmpDir, effort: 'low' });
      expect(fresh.effortPending).toBeUndefined();
      sm.shutdownAll();
    });

    it('reports the pending effort to a client reopening the chat', async () => {
      const { sm, sessionId, finish } = await running();
      finish();
      sm.sendMessage(sessionId, 'second');
      sm.updateSession(sessionId, { effort: 'high' });
      const reattached = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-1' });
      expect(reattached).toMatchObject({ sessionId, effort: 'high', effortPending: true });
      sm.shutdownAll();
    });

    it('rejects any other setting, alone or combined with effort', async () => {
      const { sm, sessionId, settings } = await running();
      for (const changes of [{}, { model: 'haiku' }, { effort: 'high' as const, safeMode: false }, { effort: 'high' as const, model: null }]) {
        expect(() => sm.updateSession(sessionId, changes)).toThrow(SessionBusyError);
      }
      expect(sm.getLaunchSettings(sessionId).effort).toBe('low');
      expect(settings()).toEqual([]);
      sm.shutdownAll();
    });

    it('clears the pending flag when the turn ends and respawns on the next message', async () => {
      const { adapter, sm, sessionId, proc, events, settings, finish } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      finish();
      expect(proc.killed).toBe(false);
      expect(settings().at(-1)).toEqual({ type: 'session_settings', effort: 'high', effortPending: false });
      expect(events.at(-1)?.type).toBe('session_settings');
      sm.sendMessage(sessionId, 'second');
      expect(proc.killed).toBe(true);
      expect(lastEffort(adapter)).toBe('high');
      expect(adapter.spawnCalls[1].conversationId).toBe('conv-1');
      expect(settings()).toHaveLength(2);
      sm.shutdownAll();
    });

    it('keeps accepting messages sent into the running turn', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { adapter, sm, sessionId, proc } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      sm.sendMessage(sessionId, 'more');
      expect(proc.sentMessages).toEqual(['first', 'more']);
      expect(adapter.spawnCalls).toHaveLength(1);
      warn.mockRestore();
      sm.shutdownAll();
    });

    it('replaces the process before a queued message is drained', async () => {
      const { adapter, sm, sessionId, proc, settings, finish } = await running();
      sm.enqueueMessage(sessionId, 'queued');
      sm.updateSession(sessionId, { effort: 'high' });
      finish();
      expect(proc.killed).toBe(true);
      expect(proc.sentMessages).toEqual(['first']);
      expect(adapter.lastProcess!.sentMessages).toEqual(['queued']);
      expect(lastEffort(adapter)).toBe('high');
      expect(settings().map((e) => e.type === 'session_settings' && e.effortPending)).toEqual([true, false]);
      sm.shutdownAll();
    });

    it('applies the new effort to stop and send', async () => {
      const { adapter, sm, sessionId, settings } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      sm.interruptAndSendNow(sessionId, 'instead');
      expect(lastEffort(adapter)).toBe('high');
      expect(adapter.lastProcess!.sentMessages).toEqual(['instead']);
      expect(settings().at(-1)).toMatchObject({ effortPending: false });
      sm.shutdownAll();
    });

    it('applies the new effort to automatic turns', async () => {
      const { adapter, sm, sessionId, finish } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      finish();
      sm.queueOrSend(sessionId, 'fix it', undefined, 'supervisor');
      expect(lastEffort(adapter)).toBe('high');
      sm.shutdownAll();
    });

    it('gives side agents the new effort', async () => {
      const { sm, sessionId } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      expect(sm.getSideParent(sessionId)?.spawn.effort).toBe('high');
      sm.shutdownAll();
    });

    it('does not respawn when the effort is set back before the turn ends', async () => {
      const { adapter, sm, sessionId, proc, settings, finish } = await running();
      sm.updateSession(sessionId, { effort: 'high' });
      expect(sm.updateSession(sessionId, { effort: 'low' })).toMatchObject({ effortPending: false });
      expect(settings().at(-1)).toEqual({ type: 'session_settings', effort: 'low', effortPending: false });
      finish();
      sm.sendMessage(sessionId, 'second');
      expect(proc.killed).toBe(false);
      expect(adapter.spawnCalls).toHaveLength(1);
      expect(settings()).toHaveLength(2);
      sm.shutdownAll();
    });

    it('treats a reset to the default effort like any other change', async () => {
      const { adapter, sm, sessionId, settings, finish } = await running();
      sm.updateSession(sessionId, { effort: null });
      expect(settings()).toEqual([{ type: 'session_settings', effortPending: true }]);
      finish();
      sm.sendMessage(sessionId, 'second');
      expect(adapter.spawnCalls).toHaveLength(2);
      expect(lastEffort(adapter)).toBeUndefined();
      sm.shutdownAll();
    });

    it('still retires the process at once when changed while idle', async () => {
      const { sm, sessionId, proc, settings, finish } = await running();
      finish();
      expect(sm.updateSession(sessionId, { effort: 'high' })).toMatchObject({ effortPending: false });
      expect(proc.killed).toBe(true);
      expect(settings()).toEqual([{ type: 'session_settings', effort: 'high', effortPending: false }]);
      sm.shutdownAll();
    });

    it('announces model changes but not other settings', async () => {
      const { sm, sessionId, settings, finish } = await running();
      finish();
      sm.updateSession(sessionId, { safeMode: true });
      expect(settings()).toEqual([]);
      sm.updateSession(sessionId, { model: 'haiku' });
      expect(settings()).toEqual([{ type: 'session_settings', model: 'haiku', effort: 'low', effortPending: false }]);
      sm.shutdownAll();
    });

    it('keeps only the latest settings event for replay and leaves it out of the log', async () => {
      const append = vi.fn(async (..._args: unknown[]) => 1);
      const adapter = new FakeAdapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { harnessLog: { append, read: async () => [], fork: async () => {}, flush: async () => {} } as never },
      );
      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir, conversationId: 'conv-log' });
      sm.sendMessage(sessionId, 'first');
      sm.updateSession(sessionId, { effort: 'high' });
      sm.updateSession(sessionId, { effort: 'max' });
      const replay: StreamEventPayload[] = [];
      sm.subscribe(sessionId, 0, (ev) => replay.push(ev.event));
      expect(replay.filter((e) => e.type === 'session_settings')).toEqual([
        { type: 'session_settings', effort: 'max', effortPending: true },
      ]);
      expect(append.mock.calls.map((call) => (call[3] as StreamEventPayload).type)).not.toContain('session_settings');
      sm.shutdownAll();
    });
  });

  describe('idle process retirement', () => {
    it('retires an idle process via retireSessionProcess without deleting the session or recording an interruption, and respawns with resume', async () => {
      const adapter = new FakeAdapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { maxRunningProcesses: 5 },
      );

      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      expect(sm.retireSessionProcess(sessionId)).toBe(false);

      sm.sendMessage(sessionId, 'first');
      const proc = adapter.lastProcess!;
      // Running session must not be retired.
      expect(sm.retireSessionProcess(sessionId)).toBe(false);
      expect(proc.killed).toBe(false);

      proc.emit({ type: 'session_started', sessionId: 'conv-retire', conversationId: 'conv-retire' });
      proc.emit({ type: 'turn_complete', conversationId: 'conv-retire' });

      // Session with a running subagent or background task must not be retired.
      proc.emit({
        type: 'subagents_updated',
        subagents: [{ id: 'bg-1', role: 'task', status: 'running', kind: 'background' }],
      });
      expect(sm.retireSessionProcess(sessionId)).toBe(false);
      expect(proc.killed).toBe(false);

      proc.emit({ type: 'subagents_updated', subagents: [] });
      // Open MCP approval/question blocks retirement until resolved.
      proc.emit({
        type: 'approval_requested',
        requestId: 'req-1',
        tool: 'Bash',
        input: { command: 'echo hi' },
      });
      expect(sm.retireSessionProcess(sessionId)).toBe(false);
      expect(proc.killed).toBe(false);
      proc.emit({ type: 'mcp_request_resolved', requestId: 'req-1' });

      // Queued message blocks retirement even at the turn_complete hook when status is already idle.
      sm.sendMessage(sessionId, 'turn-with-queue');
      expect(sm.retireSessionProcess(sessionId)).toBe(false);
      const queued = sm.queueOrSend(sessionId, 'queued follow-up');
      expect(queued.outcome).toBe('queued');
      let hookRan = false;
      let retireDuringHook: boolean | undefined;
      const unsubHook = sm.addEventHook((ctx, ev) => {
        if (ctx.sessionId === sessionId && ev.type === 'turn_complete' && !hookRan) {
          hookRan = true;
          retireDuringHook = sm.retireSessionProcess(sessionId);
        }
      });
      proc.emit({ type: 'turn_complete', conversationId: 'conv-retire' });
      unsubHook();
      expect(hookRan).toBe(true);
      expect(retireDuringHook).toBe(false);
      expect(proc.killed).toBe(false);
      expect(proc.sentMessages).toEqual(['first', 'turn-with-queue', 'queued follow-up']);
      proc.emit({ type: 'turn_complete', conversationId: 'conv-retire' });

      expect(sm.retireSessionProcess(sessionId, 'scheduled run finished')).toBe(true);
      expect(proc.killed).toBe(true);
      proc.triggerExit(0);
      expect(sm.getSessionCount()).toBe(1);
      const events: StreamEventPayload[] = [];
      sm.subscribe(sessionId, 0, (ev) => events.push(ev.event));
      expect(events.some((e) => e.type === 'turn_interrupted')).toBe(false);

      // Next message respawns the process with resume.
      sm.sendMessage(sessionId, 'second');
      expect(adapter.spawnCalls.at(-1)?.conversationId).toBe('conv-retire');
      sm.shutdownAll();
    });

    it('blocks retireSessionProcess while rewinding is in progress', async () => {
      let markStarted!: () => void;
      let unlock!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const gate = new Promise<void>((resolve) => { unlock = resolve; });
      class PausedCheckpointStore extends CheckpointStore {
        override async list(_cwd: string, _key: string) {
          markStarted();
          await gate;
          return [];
        }
      }
      const adapter = new FakeAdapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { checkpoints: new PausedCheckpointStore(), maxRunningProcesses: 5 },
      );

      const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
      sm.sendMessage(sessionId, 'first');
      const proc = adapter.lastProcess!;
      proc.emit({ type: 'turn_complete' });

      const rewindPromise = sm.rewindSession(sessionId, 1, 'conversation_only');
      await started;
      expect(sm.retireSessionProcess(sessionId)).toBe(false);
      expect(proc.killed).toBe(false);

      unlock();
      await expect(rewindPromise).resolves.toBeNull();
      expect(sm.retireSessionProcess(sessionId)).toBe(true);
      expect(proc.killed).toBe(true);
      sm.shutdownAll();
    });

    it('retireIdleProcesses retires only idle processes past idleProcessTtlMs and lets pruneIdleSessions remove them later', async () => {
      vi.useFakeTimers();
      try {
        const baseNow = Date.parse('2026-12-20T12:00:00Z');
        vi.setSystemTime(baseNow);

        const adapter = new FakeAdapter();
        const sm = new SessionManager(
          { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
          { idleProcessTtlMs: 1_000, idleTtlMs: 5_000, maxRunningProcesses: 10 },
        );

        const oldIdle = await sm.createSession({ agent: 'claude', cwd: tmpDir });
        const recentIdle = await sm.createSession({ agent: 'claude', cwd: tmpDir });
        const active = await sm.createSession({ agent: 'claude', cwd: tmpDir });
        const withBg = await sm.createSession({ agent: 'claude', cwd: tmpDir });

        sm.sendMessage(oldIdle.sessionId, 'old');
        const oldProc = adapter.lastProcess!;
        oldProc.emit({ type: 'turn_complete' });

        sm.sendMessage(withBg.sessionId, 'bg');
        const bgProc = adapter.lastProcess!;
        bgProc.emit({
          type: 'subagents_updated',
          subagents: [{ id: 'bg-1', role: 'watch', status: 'running', kind: 'background' }],
        });
        bgProc.emit({ type: 'turn_complete' });

        sm.sendMessage(active.sessionId, 'active');
        const activeProc = adapter.lastProcess!;

        // Retire check before idleProcessTtlMs passes does nothing.
        expect(sm.retireIdleProcesses(baseNow + 500)).toBe(0);

        // Start recentIdle right before the check at baseNow + 1_500.
        vi.setSystemTime(baseNow + 1_200);
        sm.sendMessage(recentIdle.sessionId, 'recent');
        const recentProc = adapter.lastProcess!;
        recentProc.emit({ type: 'turn_complete' });

        expect(sm.retireIdleProcesses(baseNow + 1_500)).toBe(1);
        expect(oldProc.killed).toBe(true);
        expect(recentProc.killed).toBe(false);
        expect(activeProc.killed).toBe(false);
        expect(bgProc.killed).toBe(false);

        // Once idleTtlMs passes, the retired session can be pruned while live-process sessions stay.
        expect(sm.pruneIdleSessions(baseNow + 6_000)).toBe(1);
        expect(sm.getSessionCount()).toBe(3);
        sm.shutdownAll();
      } finally {
        vi.useRealTimers();
      }
    });

    it('invokes retireIdleProcesses automatically on the 2-minute pruneTimer interval', async () => {
      vi.useFakeTimers();
      try {
        const baseNow = Date.parse('2026-12-20T12:00:00Z');
        vi.setSystemTime(baseNow);

        const adapter = new FakeAdapter();
        const sm = new SessionManager(
          { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
          { idleProcessTtlMs: 5_000, idleTtlMs: 10 * 60_000, maxRunningProcesses: 10 },
        );

        const { sessionId } = await sm.createSession({ agent: 'claude', cwd: tmpDir });
        sm.sendMessage(sessionId, 'idle soon');
        const proc = adapter.lastProcess!;
        proc.emit({ type: 'turn_complete' });

        await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
        expect(proc.killed).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(proc.killed).toBe(true);
        expect(sm.getSessionCount()).toBe(1);
        sm.shutdownAll();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
