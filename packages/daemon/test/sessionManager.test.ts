import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SequencedEvent, StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { SessionManager, TooManySessionsError } from '../src/sessions/sessionManager.js';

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
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-sm-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('assigns monotonic seq numbers and replays only events > sinceSeq on reconnect', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter });

    const session = await sm.createSession({ agent: 'claude', cwd: tmpDir });
    const received: SequencedEvent[] = [];
    const unsub = sm.subscribe(session.sessionId, 0, (ev) => received.push(ev));

    sm.sendMessage(session.sessionId, 'hi');
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'A' });
    adapter.lastProcess!.emit({ type: 'text_delta', text: 'B' });
    adapter.lastProcess!.emit({ type: 'turn_complete', conversationId: 'conv-99' });

    unsub();
    expect(received.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    const replayed: SequencedEvent[] = [];
    const unsub2 = sm.subscribe(session.sessionId, 2, (ev) => replayed.push(ev));
    unsub2();
    expect(replayed.map((e) => e.seq)).toEqual([3, 4]);

    // Re-attaching after turn completes returns resumeFromSeq === latestSeq so history is not duplicated
    const reattachedIdle = await sm.createSession({
      agent: 'claude',
      cwd: tmpDir,
      conversationId: 'conv-99',
    });
    expect(reattachedIdle.sessionId).toBe(session.sessionId);
    expect(reattachedIdle.latestSeq).toBe(4);
    expect(reattachedIdle.resumeFromSeq).toBe(4);
  });

  it('cancels a running turn, escalates to kill if hung, and respawns with conversationId on next message', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager({ claude: adapter, agy: adapter }, { cancelGraceMs: 20 });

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

  it('prunes expired idle sessions and enforces maxRunningProcesses', async () => {
    const adapter = new FakeAdapter();
    const sm = new SessionManager(
      { claude: adapter, agy: adapter },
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
});
