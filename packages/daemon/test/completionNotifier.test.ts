import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StreamEventPayload, SubagentInfo } from '@tillr/shared';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import { NotificationStore } from '../src/notifications.js';
import type { QuotaService } from '../src/quota.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { VerifyStore } from '../src/verifyStore.js';

const listeners = new Set<(ev: StreamEventPayload) => void>();
const emit = (ev: StreamEventPayload) => {
  for (const cb of [...listeners]) cb(ev);
};
const adapter: AgentAdapter = {
  agent: 'claude',
  buildArgs: () => [],
  spawn: (): AgentProcess => ({
    sendUserMessage() {},
    cancel() {},
    kill() {},
    onEvent: (cb) => void listeners.add(cb),
    onExit() {},
  }),
};

describe('chat completion notifications', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let sm: SessionManager;
  let store: NotificationStore;
  let id: string;

  const task = (kind: SubagentInfo['kind'], status: SubagentInfo['status'] = 'running'): SubagentInfo => ({
    id: `${kind}-1`, name: 'task', kind, status, startedAt: new Date().toISOString(),
  });
  const finishTurn = (text: string) => {
    emit({ type: 'text_delta', text });
    emit({ type: 'turn_complete', conversationId: 'c1' });
  };
  const seen = () => store.list().map((n) => [n.kind, n.preview]);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-notify-')));
    listeners.clear();
    sm = new SessionManager({ claude: adapter });
    store = new NotificationStore();
    app = buildServer({
      config: { host: '127.0.0.1', port: 0, authToken: 'test-secret-token-1234', projectsRoot: tmpDir },
      configPath: path.join(tmpDir, 'config.json'),
      sessionManager: sm,
      notificationStore: store,
      verifyStore: new VerifyStore(path.join(tmpDir, 'verify.json')),
      quotaService: { getQuota: async () => { throw new Error('unavailable'); } } as unknown as QuotaService,
      disableScheduler: true,
    });
    id = (await sm.createSession({ agent: 'claude', cwd: tmpDir })).sessionId;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    sm.sendMessage(id, 'go');
  });

  afterEach(async () => {
    vi.useRealTimers();
    sm.shutdownAll();
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** The verification hook reads its settings from disk, in real time. */
  const settleIo = async () => {
    await vi.waitFor(async () => {
      await advance(250);
      expect(store.list().length).toBeGreaterThan(0);
    }, { timeout: 10_000 });
  };

  it('notifies a simple chat promptly', async () => {
    const start = Date.now();
    finishTurn('Done');
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Done']]);
    expect(Date.now() - start).toBeLessThan(4_000);
    await advance(60_000);
    expect(store.list()).toHaveLength(1);
  });

  it('sends one notification after subagents finish and the agent resumes', async () => {
    emit({ type: 'subagents_updated', subagents: [task('subagent')] });
    finishTurn('Waiting');
    await advance(20 * 60_000);
    expect(seen()).toEqual([]);

    emit({ type: 'subagents_updated', subagents: [task('subagent', 'done')] });
    await advance(2_000);
    emit({ type: 'status_change', status: 'running' });
    await advance(30_000);
    expect(seen()).toEqual([]);

    finishTurn(' and finished');
    await advance(10_000);
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Waiting and finished']]);
  });

  it('waits for delegated agents', async () => {
    sm.updateExternalSubagent(id, 'delegation-1', task('delegation'));
    finishTurn('Delegated');
    await advance(60_000);
    expect(seen()).toEqual([]);
    sm.updateExternalSubagent(id, 'delegation-1', task('delegation', 'done'));
    await advance(5_000);
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Delegated']]);
  });

  it('does not wait forever for a background task', async () => {
    emit({ type: 'subagents_updated', subagents: [task('background')] });
    finishTurn('Server started');
    await advance(9 * 60_000);
    expect(seen()).toEqual([]);
    await advance(2 * 60_000);
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Server started']]);
  });

  it('reports only the last turn when messages are queued', async () => {
    sm.queueOrSend(id, 'next');
    finishTurn('First');
    await advance(10_000);
    expect(seen()).toEqual([]);
    finishTurn('Second');
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Second']]);
  });

  const report = () => sm.addSideReport(id, { id: 'side-1', message: 'q', status: 'done', summary: 'a' });

  it('waits for parallel agents and the turn their result starts', async () => {
    let running = true;
    sm.attachSideAgents({
      list: () => [], hasRunning: () => running, knows: () => true, cancelForRewind: async () => {}, shutdown() {},
    });
    finishTurn('Main');
    await advance(60_000);
    expect(seen()).toEqual([]);
    report();
    running = false;
    await vi.waitFor(async () => {
      await advance(250);
      expect(sm.getSupervisorContext(id).running).toBe(true);
    }, { timeout: 10_000 });
    expect(seen()).toEqual([]);
    finishTurn('Merged');
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Merged']]);
  });

  it('still reports the chat when the automatic turn cannot start', async () => {
    finishTurn('Main');
    vi.spyOn(sm, 'sendMessage').mockImplementation(() => { throw new Error('No slots'); });
    report();
    await advance(20_000);
    await settleIo();
    expect(seen()).toEqual([['turn_complete', 'Main'], ['error', 'No slots']]);
  });

  it.each([
    ['handoff_completed', []],
    ['handoff_failed', [['turn_complete', 'Work']]],
  ] as const)('handles a handoff that ends with %s', async (type, expected) => {
    // A pending note turn keeps the chat in progress until the handoff is settled.
    emit({ type: 'subagents_updated', subagents: [task('subagent')] });
    finishTurn('Work');
    sm.sendMessage(id, 'write the note', undefined, 'handoff');
    finishTurn('The note');
    await advance(10_000);
    expect(seen()).toEqual([]);
    sm.emitSessionEvent(id, type === 'handoff_completed'
      ? { type, newSessionId: 's2', notePath: '/n.md', agent: 'claude' }
      : { type, error: 'nope' });
    emit({ type: 'subagents_updated', subagents: [] });
    await advance(10_000);
    if (expected.length > 0) await settleIo();
    expect(seen()).toEqual(expected);
  });

  it('does not report a held completion after the user stops the chat', async () => {
    emit({ type: 'subagents_updated', subagents: [task('subagent')] });
    finishTurn('Waiting');
    sm.cancelTurn(id);
    await advance(60_000);
    expect(seen()).toEqual([]);
  });

  it('never delays questions and errors', () => {
    emit({ type: 'subagents_updated', subagents: [task('subagent')] });
    emit({ type: 'question_options', options: [{ value: 'yes', label: 'Yes' }] });
    emit({ type: 'error', message: 'Boom' });
    expect(seen()).toEqual([['error', 'Boom'], ['question', 'Yes']]);
  });

  it('reports a verified turn once, with the final outcome', async () => {
    const check = path.join(tmpDir, 'ok');
    vi.useRealTimers();
    await new VerifyStore(path.join(tmpDir, 'verify.json')).set(tmpDir, {
      defaultEnabled: true,
      checks: [{ id: 'c', name: 'c', command: `test -f ${check}`, enabled: true }],
    } as never);
    finishTurn('Edited');
    await vi.waitFor(() => expect(sm.getSupervisorContext(id).running).toBe(true), { timeout: 5_000 });
    expect(seen()).toEqual([]);
    await fs.writeFile(check, '');
    finishTurn('Fixed');
    await vi.waitFor(() => expect(store.list().length).toBeGreaterThan(0), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(seen()).toEqual([['turn_complete', 'Verification passed after retry']]);
  });
});
