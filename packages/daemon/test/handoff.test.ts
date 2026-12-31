import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CreateSessionRequest, StreamEventPayload, SubagentInfo } from '@tillr/shared';
import type { HandoffActivity, SessionEventContext, SessionManager } from '../src/sessions/sessionManager.js';
import { SessionNotFoundError } from '../src/sessions/sessionManager.js';
import { normalizeHandoffConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { HANDOFF_NOTE_PROMPT, HandoffConflictError, HandoffManager, noteTitle, sanitizeProjectName } from '../src/handoff.js';

type Hook = (ctx: SessionEventContext, event: StreamEventPayload) => void;

class FakeManager {
  hooks = new Set<Hook>();
  removed = new Set<(id: string) => void>();
  events: Array<{ id: string; event: StreamEventPayload }> = [];
  enqueued: Array<{ text: string; source?: string }> = [];
  created: CreateSessionRequest[] = [];
  sent: Array<{ id: string; text: string }> = [];
  /** Text the agent answers with when the note prompt arrives. */
  noteAnswer = '# Title of work\nline two';
  autoAnswer = true;
  lastText = '';
  ctx: SessionEventContext = { sessionId: 's1', agent: 'claude', cwd: '/x/proj', lastAssistantText: '', rewinding: false };
  addEventHook(h: Hook) { this.hooks.add(h); return () => this.hooks.delete(h); }
  addSessionRemovedHook(h: (id: string) => void) { this.removed.add(h); return () => this.removed.delete(h); }
  emitSessionEvent(id: string, event: StreamEventPayload) { this.events.push({ id, event }); }
  removedQueue: string[] = [];
  removeResult = true;
  info = { agent: 'claude' as const, cwd: '/x/proj', projectCwd: '/x/proj', model: 'opus', effort: 'high' as const };
  removeQueuedMessage(_id: string, qid: string) { this.removedQueue.push(qid); return { removed: this.removeResult }; }
  enqueueMessage(_id: string, text: string, _i?: undefined, source?: string) {
    this.enqueued.push({ text, source });
    if (this.autoAnswer && source === 'handoff') {
      queueMicrotask(() => {
        this.fire({ type: 'user_message', text, source: 'handoff' });
        this.lastText = this.noteAnswer;
        this.fire({ type: 'turn_complete' });
      });
    }
    return { queued: true, item: { id: 'q1' } };
  }
  sendMessage(id: string, text: string) { this.sent.push({ id, text }); }
  async createSession(req: CreateSessionRequest) {
    this.created.push(req);
    return { sessionId: 'new1', agent: req.agent, cwd: req.cwd, status: 'idle' as const };
  }
  getHandoffInfo(id: string) {
    if (id !== 's1') throw new SessionNotFoundError(id);
    return this.info;
  }
  fire(event: StreamEventPayload) {
    const ctx = { ...this.ctx, lastAssistantText: this.lastText };
    for (const h of this.hooks) h(ctx, event);
  }
  kinds() { return this.events.map((e) => e.event.type); }
}

const dirs: string[] = [];
async function setup(handoff?: { mode: 'off' | 'ask' | 'auto'; thresholdPct: number; thresholdTokens?: number }, noteTimeoutMs?: number) {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-handoff-'));
  dirs.push(vault);
  const manager = new FakeManager();
  const config = { obsidianVaultPath: vault, ...(handoff ? { handoff } : {}) };
  const hm = new HandoffManager({
    manager: manager as unknown as SessionManager,
    getConfig: () => config,
    noteTimeoutMs,
    now: () => new Date(2026, 0, 2, 3, 4),
  });
  return { vault, manager, hm, config };
}
const complete = (pct: number): StreamEventPayload => ({ type: 'turn_complete', contextTokens: pct * 10, contextWindow: 1000 });

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('HandoffManager thresholds', () => {
  it('ask mode suggests once per session', async () => {
    const f = await setup();
    f.manager.fire(complete(59));
    expect(f.manager.kinds()).toEqual([]);
    f.manager.fire(complete(61));
    f.manager.fire(complete(70));
    expect(f.manager.events).toEqual([{ id: 's1', event: { type: 'handoff_suggested', reason: 'context', contextTokens: 610, contextPct: 61 } }]);
  });

  it('token threshold fires with a 1M context window', async () => {
    const f = await setup();
    const ev = (t: number): StreamEventPayload => ({ type: 'turn_complete', contextTokens: t, contextWindow: 1_000_000 });
    f.manager.fire(ev(149_999));
    expect(f.manager.kinds()).toEqual([]);
    f.manager.fire(ev(150_000));
    f.manager.fire(ev(200_000));
    expect(f.manager.events).toEqual([{ id: 's1', event: { type: 'handoff_suggested', reason: 'context', contextTokens: 150_000, contextPct: 15 } }]);
  });

  it('token threshold works without a context window and honours custom values', async () => {
    const f = await setup({ mode: 'ask', thresholdPct: 60, thresholdTokens: 50_000 });
    f.manager.fire({ type: 'turn_complete', contextTokens: 49_000 });
    expect(f.manager.kinds()).toEqual([]);
    f.manager.fire({ type: 'turn_complete', contextTokens: 50_000 });
    expect(f.manager.events).toEqual([{ id: 's1', event: { type: 'handoff_suggested', reason: 'context', contextTokens: 50_000 } }]);
  });

  it('normalizeHandoffConfig validates thresholdTokens', () => {
    expect(normalizeHandoffConfig(undefined).thresholdTokens).toBe(150_000);
    expect(normalizeHandoffConfig({ thresholdTokens: 80_000 }).thresholdTokens).toBe(80_000);
    for (const bad of [100, 3_000_000, '5', NaN, null]) {
      expect(normalizeHandoffConfig({ thresholdTokens: bad }).thresholdTokens).toBe(150_000);
    }
  });

  it('off mode does nothing', async () => {
    const f = await setup({ mode: 'off', thresholdPct: 60 });
    f.manager.fire(complete(90));
    expect(f.manager.events).toEqual([]);
  });

  it('ignores turns while rewinding and sessions without context info', async () => {
    const f = await setup();
    f.manager.ctx = { ...f.manager.ctx, rewinding: true };
    f.manager.fire(complete(90));
    f.manager.ctx = { ...f.manager.ctx, rewinding: false };
    f.manager.fire({ type: 'turn_complete' });
    expect(f.manager.events).toEqual([]);
  });

  it('auto mode runs the handoff', async () => {
    const f = await setup({ mode: 'auto', thresholdPct: 50 });
    const handoffSpy = vi.spyOn(f.hm, 'handoff');
    f.manager.fire(complete(80));
    await vi.waitFor(() => {
      expect(f.manager.created).toHaveLength(1);
      expect(f.manager.kinds()).toEqual(['handoff_completed']);
    });
    // A handed-off session never suggests or hands off again.
    f.manager.fire(complete(80));
    f.manager.fire(complete(90));
    await Promise.allSettled(handoffSpy.mock.results.map((r) => r.value));
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(f.manager.created).toHaveLength(1);
    expect(f.manager.kinds()).toEqual(['handoff_completed']);
  });

  it('does not suggest again after an ask-mode handoff', async () => {
    const f = await setup();
    f.manager.fire(complete(80));
    await f.hm.handoff('s1', { note: 'n' });
    f.manager.events.length = 0;
    f.manager.fire(complete(90));
    expect(f.manager.events).toEqual([]);
  });
});

describe('automatic handoff with running tasks', () => {
  const build: SubagentInfo = {
    id: 'b1', name: 'Build and install', kind: 'background', status: 'running', outputFile: '/tmp/tasks/b1.output', startedAt: '2026-01-01T00:00:00Z',
  };
  const helper: SubagentInfo = { id: 'a1', name: 'Explore code', kind: 'subagent', status: 'running', startedAt: '2026-01-01T00:00:00Z' };
  const quiet: HandoffActivity = { turnRunning: false, busy: false, running: [], stopped: [] };
  const waitingFor = (...running: SubagentInfo[]): HandoffActivity => ({ ...quiet, busy: true, running });

  async function deferred(activity: HandoffActivity, note?: string) {
    const f = await setup({ mode: 'auto', thresholdPct: 50 });
    const state = { activity };
    Object.assign(f.manager, { getHandoffActivity: () => state.activity });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    if (note) await f.hm.recordNote('s1', note);
    f.manager.fire(note ? { type: 'turn_complete' } : complete(80));
    const startTurn = () => {
      state.activity = { ...state.activity, busy: true, turnRunning: true };
      f.manager.fire({ type: 'status_change', status: 'running' });
    };
    const endTurn = (next: HandoffActivity) => {
      state.activity = next;
      f.manager.fire(complete(82));
    };
    /** Lets the file writes of a started handoff finish. */
    const handedOff = async () => {
      vi.useRealTimers();
      await vi.waitFor(() => expect(f.manager.kinds()).toEqual(['handoff_completed']));
    };
    return { ...f, state, startTurn, endTurn, handedOff };
  }
  afterEach(() => vi.useRealTimers());

  it.each([['background task', build], ['subagent', helper]])('waits for a running %s and the turn that handles its result', async (_name, task) => {
    const f = await deferred(waitingFor(task));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(f.manager.enqueued).toEqual([]);
    expect(f.hm.isInProgress('s1')).toBe(true);

    f.state.activity = quiet;
    await vi.advanceTimersByTimeAsync(2_000);
    f.startTurn();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.manager.enqueued).toEqual([]);
    f.endTurn(quiet);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.manager.enqueued).toHaveLength(1);
    await f.handedOff();
    expect(f.manager.sent[0].text).not.toContain(task.name);
  });

  it('goes ahead after the limit and lists the stopped tasks before the next request', async () => {
    const f = await deferred(waitingFor(build, helper));
    f.hm.setStopsChatOnHandoff((id) => id === 's1');
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
    expect(f.manager.enqueued).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.manager.enqueued).toHaveLength(1);
    await f.handedOff();
    const text = f.manager.sent[0].text;
    expect(text).toContain('were stopped before they finished');
    expect(text).toContain('- Build and install (background task, output file: /tmp/tasks/b1.output)');
    expect(text).toContain('- Explore code (subagent)');
    expect(text).not.toContain('still running in the previous session');
  });

  it('never cuts a running turn short, even after the limit', async () => {
    const f = await deferred(waitingFor(build));
    f.startTurn();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.manager.enqueued).toEqual([]);
    f.endTurn(waitingFor(build));
    await vi.advanceTimersByTimeAsync(250);
    expect(f.manager.enqueued).toHaveLength(1);
    await f.handedOff();
  });

  it('uses the recorded note, or a newer one when another turn ran meanwhile', async () => {
    const same = await deferred(waitingFor(build), 'first note');
    same.state.activity = quiet;
    await vi.advanceTimersByTimeAsync(5_000);
    await same.handedOff();
    expect(same.manager.enqueued).toEqual([]);
    expect(same.manager.sent[0].text).toContain('first note');

    const asked = await deferred(waitingFor(build), 'first note');
    asked.startTurn();
    asked.endTurn(quiet);
    await vi.advanceTimersByTimeAsync(5_000);
    await asked.handedOff();
    expect(asked.manager.enqueued).toHaveLength(1);
    expect(asked.manager.sent[0].text).not.toContain('first note');

    const updated = await deferred(waitingFor(build), 'first note');
    updated.startTurn();
    await updated.hm.recordNote('s1', 'second note');
    updated.endTurn(quiet);
    await vi.advanceTimersByTimeAsync(5_000);
    await updated.handedOff();
    expect(updated.manager.enqueued).toEqual([]);
    expect(updated.manager.sent[0].text).toContain('second note');
  });

  it.each(['stop', 'abort', 'mode', 'removed'])('gives up the waiting handoff (%s)', async (how) => {
    const f = await deferred(waitingFor(build));
    if (how === 'stop') f.manager.fire({ type: 'status_change', status: 'idle' });
    else if (how === 'abort') f.hm.abort('s1');
    else if (how === 'mode') Object.assign(f.config, { handoff: { mode: 'off', thresholdPct: 50 } });
    else for (const h of f.manager.removed) h('s1');
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.hm.isInProgress('s1')).toBe(false);
    expect(f.manager.enqueued).toEqual([]);
    expect(f.manager.created).toEqual([]);
  });

  it('does not delay a manual handoff, and reports what it leaves running', async () => {
    const f = await deferred(waitingFor(build));
    const done = f.hm.handoff('s1', { note: 'manual', nextRequest: 'do more' });
    await f.handedOff();
    await done;
    expect(f.manager.created).toHaveLength(1);
    const text = f.manager.sent[0].text;
    expect(text).toContain('still running in the previous session');
    expect(text).not.toContain('were stopped');
    expect(text.indexOf('Build and install')).toBeLessThan(text.indexOf('do more'));
  });

  it('reports once a task that dies while the handoff is running', async () => {
    const f = await setup();
    let activity = waitingFor(build);
    Object.assign(f.manager, { getHandoffActivity: () => activity });
    const create = f.manager.createSession.bind(f.manager);
    f.manager.createSession = async (req) => {
      activity = { ...quiet, stopped: [{ ...build, status: 'error' }] };
      return create(req);
    };
    await f.hm.handoff('s1', { note: 'n' });
    const text = f.manager.sent[0].text;
    expect(text).toContain('were stopped before they finished');
    expect(text.split('Build and install')).toHaveLength(2);
    expect(text).not.toContain('still running in the previous session');
  });

  it('reports tasks that had already died with their process', async () => {
    const f = await setup();
    Object.assign(f.manager, { getHandoffActivity: () => ({ ...quiet, stopped: [{ ...build, status: 'error' }] }) });
    await f.hm.handoff('s1', { note: 'n' });
    expect(f.manager.sent[0].text).toMatch(/were stopped[^]*Build and install/);
  });
});

describe('HandoffManager.handoff', () => {
  it('asks for a note, persists it and starts a linked session', async () => {
    const f = await setup();
    const res = await f.hm.handoff('s1', {});
    expect(f.manager.enqueued).toEqual([{ text: HANDOFF_NOTE_PROMPT, source: 'handoff' }]);
    const dir = path.join(f.vault, 'Progetti', 'proj');
    expect(res).toEqual({ sessionId: 'new1', notePath: path.join(dir, 'handoff.md') });
    expect(await fs.readFile(res.notePath, 'utf8')).toBe('# Title of work\nline two\n');
    expect(await fs.readFile(path.join(dir, 'handoff-log.md'), 'utf8')).toBe('- 2026-01-02 03:04 — Title of work (claude)\n');
    expect(f.manager.created[0]).toMatchObject({ agent: 'claude', cwd: '/x/proj', model: 'opus', effort: 'high', handoffFromSessionId: 's1' });
    expect(f.manager.sent[0].id).toBe('new1');
    expect(f.manager.sent[0].text).toContain('# Title of work');
    expect(f.manager.sent[0].text).toContain(res.notePath);
    expect(f.manager.events.at(-1)?.event).toEqual({ type: 'handoff_completed', newSessionId: 'new1', notePath: res.notePath, agent: 'claude', model: 'opus' });

    // Second handoff overwrites the note and appends to the log.
    f.manager.noteAnswer = 'plain first line';
    await f.hm.handoff('s1', { agent: 'codex', model: 'gpt' });
    expect(await fs.readFile(res.notePath, 'utf8')).toBe('plain first line\n');
    expect((await fs.readFile(path.join(dir, 'handoff-log.md'), 'utf8')).split('\n').filter(Boolean)).toHaveLength(2);
    expect(f.manager.created[1]).toMatchObject({ agent: 'codex', model: 'gpt' });
    expect(f.manager.created[1].effort).toBeUndefined();

    // Same agent with a different model must not inherit the old effort.
    await f.hm.handoff('s1', { model: 'sonnet' });
    expect(f.manager.created[2]).toMatchObject({ agent: 'claude', model: 'sonnet' });
    expect(f.manager.created[2].effort).toBeUndefined();
  });

  it('uses an explicit or MCP-recorded note without prompting', async () => {
    const f = await setup();
    expect(await f.hm.recordNote('s1', '# From agent\nbody')).toEqual({ status: 'scheduled' });
    await f.hm.handoff('s1');
    expect(f.manager.enqueued).toEqual([]);
    expect(f.manager.sent[0].text).toContain('# From agent');
    await f.hm.handoff('s1', { note: '# Explicit' });
    expect(f.manager.sent[1].text).toContain('# Explicit');
  });

  it('MCP note: ask suggests after the turn, auto hands off, off is disabled', async () => {
    const ask = await setup();
    await ask.hm.recordNote('s1', 'my note');
    expect(ask.manager.events).toEqual([]);
    ask.manager.fire({ type: 'turn_complete' });
    expect(ask.manager.events).toEqual([{ id: 's1', event: { type: 'handoff_suggested', reason: 'agent', note: 'my note' } }]);

    const auto = await setup({ mode: 'auto', thresholdPct: 60 });
    await auto.hm.recordNote('s1', 'my note');
    auto.manager.fire({ type: 'turn_complete' });
    await vi.waitFor(() => expect(auto.manager.sent).toHaveLength(1));
    expect(auto.manager.enqueued).toEqual([]);
    expect(auto.manager.sent[0].text).toContain('my note');

    const off = await setup({ mode: 'off', thresholdPct: 60 });
    expect(await off.hm.recordNote('s1', 'x')).toEqual({ status: 'disabled' });
  });

  it('appends the labelled next request to the first message but not to the saved note', async () => {
    const f = await setup();
    const res = await f.hm.handoff('s1', { note: '# n', nextRequest: '  add the modal  ' });
    expect(f.manager.sent[0].text).toBe(
      `# n\n\n---\nContinue from here. (Handoff from a previous tillr session; full note saved at ${res.notePath}.)` +
        "\n\nThe user's next request:\n\nadd the modal",
    );
    expect(await fs.readFile(res.notePath, 'utf8')).toBe('# n\n');
  });

  it('leaves the first message unchanged without a next request', async () => {
    for (const nextRequest of [undefined, '', ' \n\t ']) {
      const f = await setup();
      const res = await f.hm.handoff('s1', { note: '# n', nextRequest });
      expect(f.manager.sent[0].text).toBe(
        `# n\n\n---\nContinue from here. (Handoff from a previous tillr session; full note saved at ${res.notePath}.)`,
      );
    }
  });

  it('fails instead of saving a usage-limit reply as the note', async () => {
    const f = await setup();
    f.manager.noteAnswer = "You've hit your limit \u00b7 resets 3pm";
    await expect(f.hm.handoff('s1', {})).rejects.toThrow('The agent hit its usage limit and could not write the handoff note');
    expect(f.manager.events.map((e) => e.event)).toEqual([
      { type: 'handoff_failed', error: 'The agent hit its usage limit and could not write the handoff note' },
    ]);
    expect(f.manager.created).toEqual([]);
    expect(f.manager.sent).toEqual([]);
    await expect(fs.readdir(f.vault)).resolves.toEqual([]);
  });

  it('does not apply the usage-limit detector to provided or recorded notes', async () => {
    const f = await setup();
    await expect(f.hm.handoff('s1', { note: 'fix the usage limit banner' })).resolves.toBeDefined();
    const g = await setup();
    await g.hm.recordNote('s1', 'quota exceeded handling');
    await expect(g.hm.handoff('s1')).resolves.toBeDefined();
  });

  it('rejects concurrent handoffs of the same session', async () => {
    const f = await setup();
    f.manager.autoAnswer = false;
    const first = f.hm.handoff('s1', {});
    await expect(f.hm.handoff('s1', {})).rejects.toBeInstanceOf(HandoffConflictError);
    f.manager.lastText = 'a note';
    f.manager.fire({ type: 'user_message', text: 'x', source: 'handoff' });
    f.manager.fire({ type: 'turn_complete' });
    await expect(first).resolves.toMatchObject({ sessionId: 'new1' });
  });

  it('abort during the note turn or while the new session is created never starts the new chat', async () => {
    const f = await setup();
    f.manager.autoAnswer = false;
    const waiting = f.hm.handoff('s1');
    f.hm.abort('s1');
    await expect(waiting).rejects.toThrow('cancelled');
    expect(f.hm.isInProgress('s1')).toBe(false);
    expect(f.manager.created).toEqual([]);

    const create = f.manager.createSession.bind(f.manager);
    f.manager.createSession = async (req) => {
      f.hm.abort('s1');
      return create(req);
    };
    await expect(f.hm.handoff('s1', { note: 'n' })).rejects.toThrow('cancelled');
    expect(f.manager.sent).toEqual([]);

    f.manager.createSession = create;
    await expect(f.hm.handoff('s1', { note: 'n' })).resolves.toMatchObject({ sessionId: 'new1' });
  });

  it('fails with handoff_failed on timeout', async () => {
    const f = await setup(undefined, 20);
    f.manager.autoAnswer = false;
    await expect(f.hm.handoff('s1', {})).rejects.toThrow(/Timed out/);
    expect(f.manager.kinds()).toEqual(['handoff_failed']);
    // The guard is released so the user can retry.
    await expect(f.hm.handoff('s1', { note: 'n' })).resolves.toBeDefined();
  });

  it('removes the queued note prompt on timeout', async () => {
    const f = await setup(undefined, 20);
    f.manager.autoAnswer = false;
    await expect(f.hm.handoff('s1', {})).rejects.toThrow(/Timed out/);
    expect(f.manager.removedQueue).toEqual(['q1']);
    // Nothing left to swallow: the next ordinary turn is handled normally.
    f.manager.fire(complete(90));
    expect(f.manager.kinds()).toEqual(['handoff_failed', 'handoff_suggested']);
  });

  it('swallows a late note turn after timeout', async () => {
    const f = await setup(undefined, 20);
    f.manager.autoAnswer = false;
    f.manager.removeResult = false;
    await expect(f.hm.handoff('s1', {})).rejects.toThrow(/Timed out/);
    f.manager.fire({ type: 'user_message', text: 'x', source: 'handoff' });
    f.manager.lastText = 'late note';
    f.manager.fire(complete(95));
    expect(f.manager.kinds()).toEqual(['handoff_failed']);
    f.manager.fire(complete(95));
    expect(f.manager.kinds()).toEqual(['handoff_failed', 'handoff_suggested']);
  });

  it('creates the new session in the main project folder for worktree sessions', async () => {
    const f = await setup();
    f.manager.info = { ...f.manager.info, cwd: '/wt/abc', projectCwd: '/x/proj' };
    const res = await f.hm.handoff('s1', { note: '# n' });
    expect(f.manager.created[0].cwd).toBe('/x/proj');
    expect(res.notePath).toContain(path.join('Progetti', 'proj'));
  });

  it('forgets state when the session is removed', async () => {
    const f = await setup();
    await f.hm.recordNote('s1', 'n');
    for (const h of f.manager.removed) h('s1');
    await f.hm.handoff('s1', {});
    expect(f.manager.enqueued).toHaveLength(1);
  });
});

describe('sanitizeProjectName', () => {
  it('never yields traversal or empty names', () => {
    expect(sanitizeProjectName('..')).toBe('project');
    expect(sanitizeProjectName('.')).toBe('project');
    expect(sanitizeProjectName('')).toBe('project');
    expect(sanitizeProjectName('   ')).toBe('project');
    expect(sanitizeProjectName('a/b')).toBe('a_b');
    expect(sanitizeProjectName('.hidden')).toBe('hidden');
  });
});

describe('noteTitle', () => {
  it('uses the first heading or line, trimmed to 80 chars', () => {
    expect(noteTitle('intro\n## Heading here')).toBe('Heading here');
    expect(noteTitle('\n\n  just text ')).toBe('just text');
    expect(noteTitle('# ' + 'a'.repeat(100))).toHaveLength(80);
  });
});

describe('handoff REST', () => {
  const token = 'tok-handoff-1234';
  async function build(handoffManager?: HandoffManager) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-handoff-rest-'));
    dirs.push(dir);
    const config: Parameters<typeof buildServer>[0]['config'] = { host: '127.0.0.1', port: 0, authToken: token, projectsRoot: dir, obsidianVaultPath: path.join(dir, 'vault') };
    const sessionManager = { getSupervisorContext: (id: string) => { if (id !== 's1') throw new SessionNotFoundError(id); return {}; }, shutdownAll: () => undefined, getHandoffInfo: (id: string) => { if (id !== 's1') throw new SessionNotFoundError(id); return { agent: 'claude', cwd: '/x', projectCwd: '/x' }; }, addEventHook: () => () => undefined, addSessionRemovedHook: () => () => undefined } as unknown as SessionManager;
    const app = buildServer({ config, configPath: path.join(dir, 'config.json'), sessionManager, handoffManager, modelService: { isAvailable: async () => true, supportsEffort: async () => true, invalidate: () => undefined } as never });
    await app.ready();
    return { app, dir, config };
  }
  const headers = { authorization: `Bearer ${token}` };

  it('GET/PUT config validates and persists', async () => {
    const { app, dir, config } = await build();
    const get = await app.inject({ method: 'GET', url: '/api/handoff/config', headers });
    expect(get.json()).toEqual({ mode: 'ask', thresholdPct: 60, thresholdTokens: 150000, vaultPath: path.join(dir, 'vault') });
    const put = await app.inject({ method: 'PUT', url: '/api/handoff/config', headers, payload: { mode: 'auto', thresholdPct: 75 } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ mode: 'auto', thresholdPct: 75 });
    expect(config.handoff).toEqual({ mode: 'auto', thresholdPct: 75, thresholdTokens: 150000 });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).handoff).toEqual({ mode: 'auto', thresholdPct: 75, thresholdTokens: 150000 });
    const partial = await app.inject({ method: 'PUT', url: '/api/handoff/config', headers, payload: { mode: 'off' } });
    expect(partial.json()).toMatchObject({ mode: 'off', thresholdPct: 75 });
    for (const payload of [{ mode: 'x' }, { thresholdPct: 5 }, { thresholdPct: 99 }, { thresholdPct: '60' }, { thresholdTokens: 100 }, { thresholdTokens: 5_000_000 }, { thresholdTokens: '1' }, { foo: 1 }]) {
      const bad = await app.inject({ method: 'PUT', url: '/api/handoff/config', headers, payload });
      expect(bad.statusCode).toBe(400);
    }
    await app.close();
  });

  it('POST handoff maps 200 / 404 / 409 / 400', async () => {
    let mode: 'ok' | 'busy' = 'ok';
    const stub = {
      getConfig: () => ({ mode: 'ask', thresholdPct: 60 }),
      getVaultPath: () => '/v',
      dispose: () => undefined,
      setStopsChatOnHandoff: () => undefined,
      start: () => { if (mode === 'busy') throw new HandoffConflictError(); },
    } as unknown as HandoffManager;
    const { app } = await build(stub);
    const post = (id: string, payload: unknown = {}) => app.inject({ method: 'POST', url: `/api/sessions/${id}/handoff`, headers, payload: payload as object });
    const ok = await post('s1', { agent: 'codex' });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toEqual({ status: 'started' });
    expect((await post('nope')).statusCode).toBe(404);
    expect((await post('s1', { agent: 'bogus' })).statusCode).toBe(400);
    expect((await post('s1', { billingMode: 'local' })).statusCode).toBe(400);
    mode = 'busy';
    expect((await post('s1')).statusCode).toBe(409);
    await app.close();
  });

  it('POST handoff validates and forwards nextRequest', async () => {
    const started: unknown[] = [];
    const stub = {
      getConfig: () => ({ mode: 'ask', thresholdPct: 60 }),
      getVaultPath: () => '/v',
      dispose: () => undefined,
      setStopsChatOnHandoff: () => undefined,
      start: (_id: string, opts: unknown) => { started.push(opts); },
    } as unknown as HandoffManager;
    const { app } = await build(stub);
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/sessions/s1/handoff', headers, payload });
    for (const nextRequest of [5, null, ['x'], 'a'.repeat(20_001)]) {
      const bad = await post({ nextRequest });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toEqual({ error: 'Invalid nextRequest' });
    }
    expect(started).toEqual([]);
    const max = 'a'.repeat(20_000);
    expect((await post({ nextRequest: max })).statusCode).toBe(202);
    expect(started).toEqual([{ nextRequest: max }]);
    await app.close();
  });

  it('POST handoff returns 202 and later emits handoff_completed', async () => {
    const f = await setup();
    const { app } = await build(f.hm);
    const res = await app.inject({ method: 'POST', url: '/api/sessions/s1/handoff', headers, payload: { note: '# hi' } });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(f.manager.kinds()).toEqual(['handoff_completed']));
    await app.close();
  });
});
