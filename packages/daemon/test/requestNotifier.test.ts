import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { McpRequestOutcome, NotificationStreamEvent, StreamEventPayload } from '@tillr/shared';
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

describe('pending request notifications', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let sm: SessionManager;
  let store: NotificationStore;
  let id: string;
  let broadcasts: NotificationStreamEvent[];

  const approve = (requestId: string, action = 'Run a command') =>
    sm.emitSessionEvent(id, { type: 'approval_requested', requestId, action });
  const ask = (requestId: string, question = 'Which one?', questionIndex?: number) =>
    sm.emitSessionEvent(id, { type: 'user_question', requestId, question, questionIndex, questionTotal: questionIndex ? 3 : undefined });
  const resolve = (requestId: string, outcome: McpRequestOutcome = 'answered') =>
    sm.emitSessionEvent(id, { type: 'mcp_request_resolved', requestId, outcome });
  const options = () => emit({ type: 'question_options', options: [{ value: 'yes', label: 'Yes' }] });
  const seen = () => store.list().map((n) => [n.kind, n.preview, n.read]).reverse();

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-request-')));
    listeners.clear();
    sm = new SessionManager({ claude: adapter });
    store = new NotificationStore();
    broadcasts = [];
    store.subscribe((ev) => broadcasts.push(ev));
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
    sm.sendMessage(id, 'go');
  });

  afterEach(async () => {
    vi.useRealTimers();
    sm.shutdownAll();
    await app.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('notifies an approval and a question once each', () => {
    approve('a1');
    ask('q1');
    expect(seen()).toEqual([['question', 'Run a command', false], ['question', 'Which one?', false]]);
  });

  it.each(['answered', 'denied', 'timeout', 'cancelled'] as const)('clears a request resolved as %s', (outcome) => {
    approve('a1');
    resolve('a1', outcome);
    expect(seen()).toEqual([['question', 'Run a command', true]]);
    expect(broadcasts.at(-1)).toEqual({ type: 'read', ids: [store.list()[0]!.id] });
  });

  it('clears concurrent approvals independently', () => {
    approve('a1', 'first');
    approve('a2', 'second');
    resolve('a2', 'approved');
    expect(seen()).toEqual([['question', 'first', false], ['question', 'second', true]]);
    resolve('a1', 'approved');
    expect(seen()).toEqual([['question', 'first', true], ['question', 'second', true]]);
  });

  it('notifies a batch of questions once', () => {
    for (let i = 1; i <= 3; i++) {
      ask(`q${i}`, `Question ${i}`, i);
      resolve(`q${i}`);
    }
    expect(seen()).toEqual([['question', 'Question 1', true]]);
  });

  it('never stores approval details or preview', () => {
    sm.emitSessionEvent(id, {
      type: 'approval_requested', requestId: 'a1', action: 'Run a command',
      details: 'SECRET-DETAILS', preview: 'SECRET-PREVIEW', tool: 'Bash',
    });
    expect(store.list()).toHaveLength(1);
    expect(JSON.stringify(store.list())).not.toContain('SECRET');
  });

  it('ignores decisions taken by policy', () => {
    sm.emitSessionEvent(id, { type: 'permission_decided', tool: 'Bash', effect: 'allow', reason: 'rule', source: 'policy' });
    expect(seen()).toEqual([]);
  });

  it.each(['resolved', 'unresolved'] as const)('notifies once when question_options comes first (%s)', (state) => {
    options();
    ask('q1');
    expect(seen()).toEqual([['question', 'Yes', false]]);
    if (state === 'resolved') {
      resolve('q1');
      expect(seen()).toEqual([['question', 'Yes', true]]);
    }
  });

  it('notifies once when user_question comes first', () => {
    ask('q1');
    options();
    expect(seen()).toEqual([['question', 'Which one?', false]]);
    resolve('q1');
    expect(seen()).toEqual([['question', 'Which one?', true]]);
  });

  it('notifies a question asked after the options were retired', () => {
    options();
    emit({ type: 'question_options', options: [] });
    ask('q1');
    expect(store.list()).toHaveLength(2);
  });

  it('resets per-turn state on a new message but keeps open requests', () => {
    ask('q1');
    emit({ type: 'turn_complete' });
    sm.emitSessionEvent(id, { type: 'user_message', text: 'next' });
    options();
    expect(seen().filter((n) => n[1] === 'Yes')).toEqual([['question', 'Yes', false]]);
    approve('a1');
    sm.emitSessionEvent(id, { type: 'user_message', text: 'again' });
    const before = broadcasts.length;
    resolve('a1');
    // Already read by the new message: nothing left to broadcast.
    expect(broadcasts).toHaveLength(before);
    expect(store.list().every((n) => n.read)).toBe(true);
  });

  it('clears open requests when the session is removed', () => {
    approve('a1');
    (sm as unknown as { notifySessionRemoved(sessionId: string): void }).notifySessionRemoved(id);
    expect(seen()).toEqual([['question', 'Run a command', true]]);
  });

  it.each(['subagent', 'side'] as const)('keeps one completion after a resolved request (%s running)', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let running = true;
    if (kind === 'side') {
      sm.attachSideAgents({
        list: () => [], hasRunning: () => running, knows: () => true, cancelForRewind: async () => {}, shutdown() {},
      });
    } else {
      emit({ type: 'subagents_updated', subagents: [{ id: 's', name: 'task', kind, status: 'running', startedAt: new Date().toISOString() }] });
    }
    approve('a1');
    emit({ type: 'text_delta', text: 'Done' });
    emit({ type: 'turn_complete' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen()).toEqual([['question', 'Run a command', false]]);

    resolve('a1', 'approved');
    running = false;
    emit({ type: 'subagents_updated', subagents: [] });
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(250);
      expect(store.list()).toHaveLength(2);
    }, { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen()).toEqual([['question', 'Run a command', true], ['turn_complete', 'Done', false]]);
  });
});
