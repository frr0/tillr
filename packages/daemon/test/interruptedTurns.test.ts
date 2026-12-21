import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SequencedEvent, StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { HarnessEventLog } from '../src/harnessLog.js';
import { TurnStore } from '../src/turnStore.js';

type ExitCb = (code: number | null, signal: NodeJS.Signals | null, synthetic?: boolean) => void;

class Proc implements AgentProcess {
  private eventCbs = new Set<(ev: StreamEventPayload) => void>();
  private exitCbs = new Set<ExitCb>();
  emit(ev: StreamEventPayload) {
    for (const cb of this.eventCbs) cb(ev);
  }
  exit(code: number | null = 0, signal: NodeJS.Signals | null = null, synthetic = false) {
    for (const cb of this.exitCbs) cb(code, signal, synthetic);
  }
  sendUserMessage(): void {}
  cancel(): void {}
  kill(): void {}
  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.eventCbs.add(cb);
  }
  onExit(cb: ExitCb): void {
    this.exitCbs.add(cb);
  }
}

class Adapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  last: Proc | null = null;
  buildArgs(): string[] {
    return [];
  }
  spawn(_opts: SpawnOptions): AgentProcess {
    this.last = new Proc();
    return this.last;
  }
}

const stores: TurnStore[] = [];
/** Resolves once every write queued so far by any store of this test has landed. */
const flush = async () => {
  await Promise.all(stores.map((s) => s.list()));
};

describe('interrupted turns', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    stores.length = 0;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-turns-'));
    file = path.join(dir, 'turn-state.json');
  });
  afterEach(async () => {
    await flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const make = (adapter = new Adapter()) => {
    const store = new TurnStore(file);
    stores.push(store);
    return {
      adapter,
      sm: new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { cancelGraceMs: 10, turnStore: store },
      ),
    };
  };
  const open = (sm: SessionManager, conversationId = 'conv-1') =>
    sm.createSession({ agent: 'claude', cwd: dir, conversationId });
  const stored = async () => JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"turns":[]}')).turns;

  it('reports a process exit mid-turn and returns it on reopen', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    const events: SequencedEvent[] = [];
    sm.subscribe(s.sessionId, 0, (e) => events.push(e));
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.exit(1, null);
    const ev = events.find((e) => e.event.type === 'turn_interrupted')!;
    expect(ev.event).toMatchObject({ reason: 'process_exit' });
    const again = await open(sm);
    expect(again.interrupted).toMatchObject({ reason: 'process_exit' });
    await flush();
    expect((await stored())[0]).toMatchObject({ state: 'interrupted', reason: 'process_exit' });
  });

  it('reports a signal kill even without an error event', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.exit(null, 'SIGKILL');
    expect((await open(sm)).interrupted?.reason).toBe('process_exit');
  });

  it('does not report a crash after an agent-reported error', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.emit({ type: 'error', message: 'boom' });
    adapter.last!.exit(1, null, false);
    expect((await open(sm)).interrupted).toBeUndefined();
  });

  it('reports a crash whose only error is the synthetic exit error', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.emit({ type: 'error', message: 'exited with code 1' });
    adapter.last!.exit(1, null, true);
    expect((await open(sm)).interrupted?.reason).toBe('process_exit');
  });

  it('does not report cancel, interrupt-and-send, normal completion or an idle exit', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'one');
    const first = adapter.last!;
    sm.cancelTurn(s.sessionId);
    first.exit(null, 'SIGTERM');
    expect((await open(sm)).interrupted).toBeUndefined();

    sm.sendMessage(s.sessionId, 'two');
    sm.interruptAndSendNow(s.sessionId, 'three');
    adapter.last!.emit({ type: 'turn_complete', conversationId: 'conv-1' });
    adapter.last!.exit(0, null);
    expect((await open(sm)).interrupted).toBeUndefined();
    await flush();
    expect(await stored()).toEqual([]);
  });

  it('keeps a turn held for background agents as running and skips it when the exit follows turn_complete', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.emit({ type: 'turn_complete', conversationId: 'conv-1' });
    adapter.last!.exit(null, 'SIGTERM');
    expect((await open(sm)).interrupted).toBeUndefined();
  });

  it('keeps the queue behaviour and reports nothing when messages are queued', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    sm.enqueueMessage(s.sessionId, 'later');
    const first = adapter.last!;
    first.exit(1, null);
    expect(adapter.last).not.toBe(first);
    expect((await open(sm)).interrupted).toBeUndefined();
  });

  it('is cleared by a new turn', async () => {
    const { adapter, sm } = make();
    const s = await open(sm);
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.exit(1, null);
    expect((await open(sm)).interrupted).toBeDefined();
    sm.sendMessage(s.sessionId, 'Continue');
    expect((await open(sm)).interrupted).toBeUndefined();
    await flush();
    expect((await stored())[0]).toMatchObject({ state: 'in_flight' });
  });

  it('records the turn when the conversation id arrives mid-turn', async () => {
    const { adapter, sm } = make();
    const s = await sm.createSession({ agent: 'claude', cwd: dir });
    sm.sendMessage(s.sessionId, 'hi');
    await flush();
    expect(await stored()).toEqual([]);
    adapter.last!.emit({ type: 'session_started', sessionId: 'x', conversationId: 'conv-9' });
    await flush();
    expect((await stored())[0]).toMatchObject({ conversationId: 'conv-9', state: 'in_flight' });
    adapter.last!.exit(null, 'SIGKILL');
    expect((await sm.createSession({ agent: 'claude', cwd: dir, conversationId: 'conv-9' })).interrupted).toBeDefined();
  });

  it('keeps old behaviour when the conversation id is unknown', async () => {
    const { adapter, sm } = make();
    const s = await sm.createSession({ agent: 'claude', cwd: dir });
    const events: SequencedEvent[] = [];
    sm.subscribe(s.sessionId, 0, (e) => events.push(e));
    sm.sendMessage(s.sessionId, 'hi');
    adapter.last!.exit(null, 'SIGKILL');
    expect(events.some((e) => e.event.type === 'turn_interrupted')).toBe(false);
  });

  it('turns an in-flight turn left by a previous daemon into a daemon_restart interruption', async () => {
    const first = make();
    const s = await open(first.sm);
    first.sm.sendMessage(s.sessionId, 'hi');
    await flush();
    first.sm.shutdownAll();
    first.adapter.last!.exit(null, 'SIGTERM');
    await flush();
    expect((await stored())[0]).toMatchObject({ state: 'in_flight' });

    const second = make();
    const reopened = await open(second.sm);
    expect(reopened.interrupted).toMatchObject({ reason: 'daemon_restart' });
    second.sm.sendMessage(reopened.sessionId, 'Continue');
    // A turn started after the restart is in flight again, but one that completed is cleared.
    second.adapter.last!.emit({ type: 'turn_complete', conversationId: 'conv-1' });
    await flush();
    const third = make();
    expect((await open(third.sm)).interrupted).toBeUndefined();
  });

  it('survives a missing or corrupt store', async () => {
    await fs.writeFile(file, '{not json');
    const { sm } = make();
    expect((await open(sm)).interrupted).toBeUndefined();
    await fs.writeFile(file, JSON.stringify({ turns: [null, 3, { agent: 'x' }] }));
    expect((await open(make().sm)).interrupted).toBeUndefined();
  });
});

describe('harness log wiring', () => {
  it('logs events in order under the conversation id, including pre-session_started ones', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-hl-'));
    try {
      const log = new HarnessEventLog(dir);
      const adapter = new Adapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
        { harnessLog: log },
      );
      const s = await sm.createSession({ agent: 'claude', cwd: dir });
      sm.sendMessage(s.sessionId, 'hi');
      adapter.last!.emit({ type: 'session_started', sessionId: 'x', conversationId: 'conv-h' });
      adapter.last!.emit({ type: 'text_delta', text: 'a' });
      adapter.last!.emit({ type: 'text_delta', text: 'b' });
      await log.flush();
      const events = await log.read('claude', 'conv-h');
      expect(events.map((e) => e.event.type)).toEqual([
        'user_message',
        'status_change',
        'session_started',
        'text_delta',
        'text_delta',
      ]);
      expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(events.every((e) => e.sessionId === s.sessionId)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
