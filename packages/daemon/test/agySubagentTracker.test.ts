import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SubagentInfo } from '@tillr/shared';
import { AgySubagentTracker } from '../src/adapters/agySubagentTracker.js';
import { MAX_RECENT_TOOLS, SUBAGENT_ACTIVITY_THROTTLE_MS } from '../src/adapters/subagentTracker.js';

function createSummariesDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT,
      spawner_conversation_id TEXT,
      agent_name TEXT,
      status TEXT,
      killed INTEGER DEFAULT 0,
      not_fully_idle INTEGER DEFAULT 0,
      step_count INTEGER DEFAULT 0
    );
  `);
  return db;
}

function transcriptPath(brainDir: string, id: string): string {
  return path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
}

function appendJsonl(file: string, entry: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
}

describe('AgySubagentTracker', () => {
  let tmpDir: string;
  let brainDir: string;
  let dbPath: string;
  let emitted: SubagentInfo[][];
  let nowMs: number;

  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = Date.parse('2026-06-01T12:00:00.000Z');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-agy-sub-'));
    brainDir = path.join(tmpDir, 'brain');
    dbPath = path.join(tmpDir, 'conversation_summaries.db');
    emitted = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeTracker(pollIntervalMs = 750) {
    return new AgySubagentTracker((list) => emitted.push(list), {
      brainDir,
      summariesDbPath: dbPath,
      pollIntervalMs,
      now: () => nowMs,
    });
  }

  it('tracks invoke_subagent immediately with Role/TypeName/Model formatting', () => {
    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();

    t.onToolUse('tu-1', 'invoke_subagent', { Role: 'Researcher', TypeName: 'research', Model: 'flash' });
    t.onToolUse('tu-2', 'invoke_subagent', { TypeName: 'self', Model: 'inherit' });
    t.onToolUse('tu-3', 'invoke_subagent', {});

    expect(t.hasRunningAgents()).toBe(true);
    expect(emitted.at(-1)).toEqual([
      {
        id: 'tu-1',
        toolUseId: 'tu-1',
        name: 'Researcher',
        status: 'running',
        kind: 'subagent',
        engine: 'agy',
        activity: 'research · flash',
        startedAt: '2026-06-01T12:00:00.000Z',
      },
      {
        id: 'tu-2',
        toolUseId: 'tu-2',
        name: 'self',
        status: 'running',
        kind: 'subagent',
        engine: 'agy',
        activity: 'Running self',
        startedAt: '2026-06-01T12:00:00.000Z',
      },
      {
        id: 'tu-3',
        toolUseId: 'tu-3',
        name: 'Subagent',
        status: 'running',
        kind: 'subagent',
        engine: 'agy',
        activity: 'Starting subagent',
        startedAt: '2026-06-01T12:00:00.000Z',
      },
    ]);
    t.clear();
  });

  it('ignores stale pre-turn child conversations in DB and transcript baseline', () => {
    const db = createSummariesDb(dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, agent_name, status, killed, not_fully_idle, step_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('stale-child', 'parent-1', 'Old', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 5);
    db.close();

    const pLog = transcriptPath(brainDir, 'parent-1');
    appendJsonl(pLog, {
      type: 'GENERIC',
      content: 'Created the following subagent: {"conversationId": "stale-from-log"}',
    });

    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();
    t.onToolUse('tu-new', 'invoke_subagent', { Role: 'NewWorker' });

    t.poll();
    expect(emitted.at(-1)?.[0]).toMatchObject({ id: 'tu-new', status: 'running' });

    // Now add a genuinely new child row in DB and mark it idle after running.
    const db2 = new DatabaseSync(dbPath);
    db2.prepare(
      `INSERT INTO conversation_summaries (conversation_id, spawner_conversation_id, agent_name, status, killed, not_fully_idle, step_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('fresh-child', 'parent-1', 'NewWorker', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 3);
    db2.close();

    nowMs += 1000;
    t.poll();
    expect(emitted.at(-1)?.[0]).toMatchObject({
      id: 'tu-new',
      status: 'done',
      endedAt: new Date(nowMs).toISOString(),
    });
    expect(t.hasRunningAgents()).toBe(false);
    t.clear();
  });

  it('parses child transcript incrementally, unwraps JSON-quoted PascalCase args, caps recentTools, and marks GENERIC status', () => {
    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();
    t.onToolUse('tu-1', 'invoke_subagent', { Role: 'Coder' });

    // Bind via parent transcript GENERIC entry.
    const pLog = transcriptPath(brainDir, 'parent-1');
    appendJsonl(pLog, {
      type: 'GENERIC',
      content: 'Created the following subagent: {"conversationId": "child-1"}',
    });

    const cLog = transcriptPath(brainDir, 'child-1');
    appendJsonl(cLog, {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: '"/workspace/src/app.ts"' } },
        { name: 'run_command', args: { CommandLine: '"npm test"' } },
      ],
    });
    // Write a partial line without trailing newline; it must be ignored until completed.
    fs.appendFileSync(cLog, '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"ignored"}');

    nowMs += SUBAGENT_ACTIVITY_THROTTLE_MS;
    t.poll();

    const first = emitted.at(-1)![0];
    expect(first.toolCount).toBe(2);
    expect(first.activity).toBe('run_command: npm test');
    expect(first.recentTools).toEqual([
      { id: expect.any(String), name: 'read_file', summary: '/workspace/src/app.ts', status: 'running' },
      { id: expect.any(String), name: 'run_command', summary: 'npm test', status: 'running' },
    ]);

    // Discard partial line and append valid GENERIC results (first ok, second error).
    const content = fs.readFileSync(cLog, 'utf8');
    fs.writeFileSync(cLog, content.slice(0, content.lastIndexOf('\n') + 1), 'utf8');
    appendJsonl(cLog, { type: 'GENERIC', status: 'OK' });
    appendJsonl(cLog, { type: 'GENERIC', exit_code: 1 });

    nowMs += SUBAGENT_ACTIVITY_THROTTLE_MS;
    t.poll();

    const second = emitted.at(-1)![0];
    expect(second.recentTools?.map((x) => x.status)).toEqual(['done', 'error']);

    // Exceed MAX_RECENT_TOOLS cap.
    const manyCalls = Array.from({ length: MAX_RECENT_TOOLS + 5 }, (_, i) => ({
      name: 'search',
      args: { Pattern: `"pat-${i}"` },
    }));
    appendJsonl(cLog, { type: 'PLANNER_RESPONSE', tool_calls: manyCalls });

    nowMs += SUBAGENT_ACTIVITY_THROTTLE_MS;
    t.poll();
    const third = emitted.at(-1)![0];
    expect(third.toolCount).toBe(2 + MAX_RECENT_TOOLS + 5);
    expect(third.recentTools).toHaveLength(MAX_RECENT_TOOLS);
    expect(third.recentTools![0].summary).toBe('pat-5');
    expect(third.recentTools!.at(-1)!.summary).toBe(`pat-${MAX_RECENT_TOOLS + 4}`);
    t.clear();
  });

  it('completes via fallback SYSTEM_MESSAGE sender + PLANNER_RESPONSE without tool_calls when DB is absent', () => {
    const t = makeTracker();
    t.startTurn();
    t.setSessionId('parent-late'); // baseline deferred until setSessionId
    t.onToolUse('tu-1', 'invoke_subagent', { Role: 'Scout' });
    t.onToolResult('tu-1', '{"conversationId": "child-fb"}', false);

    const cLog = transcriptPath(brainDir, 'child-fb');
    appendJsonl(cLog, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: '"a.ts"' } }] });
    appendJsonl(cLog, { type: 'PLANNER_RESPONSE' });

    const pLog = transcriptPath(brainDir, 'parent-late');
    appendJsonl(pLog, { type: 'SYSTEM_MESSAGE', content: '[Message] sender=child-fb priority=HIGH content=done' });

    nowMs += 1000;
    t.poll();
    const sub = emitted.at(-1)![0];
    expect(sub.status).toBe('done');
    expect(sub.recentTools?.[0].status).toBe('done');
    t.clear();
  });

  it('handles onToolResult errors, manage_subagents kill/kill_all, DB killed, and send_message revival', () => {
    const db = createSummariesDb(dbPath);
    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();

    t.onToolUse('tu-err', 'invoke_subagent', { Role: 'Broken' });
    t.onToolResult('tu-err', 'quota exceeded', true);
    expect(emitted.at(-1)![0]).toMatchObject({ id: 'tu-err', status: 'error', error: 'quota exceeded' });

    t.onToolUse('tu-k1', 'invoke_subagent', { Role: 'KillMe' });
    t.onToolResult('tu-k1', '{"conversationId": "c-k1"}', false);
    t.onToolUse('tu-k2', 'invoke_subagent', { Role: 'KillAllTarget' });
    t.onToolResult('tu-k2', '{"conversationId": "c-k2"}', false);

    t.onToolUse('msg-kill', 'manage_subagents', { Action: 'kill', ConversationIds: ['c-k1'] });
    expect(emitted.at(-1)!.find((x) => x.id === 'tu-k1')).toMatchObject({ status: 'error', error: 'Killed' });
    expect(emitted.at(-1)!.find((x) => x.id === 'tu-k2')?.status).toBe('running');

    t.onToolUse('msg-kill-all', 'manage_subagents', { Action: 'kill_all' });
    expect(emitted.at(-1)!.find((x) => x.id === 'tu-k2')).toMatchObject({ status: 'error', error: 'Killed' });
    expect(t.hasRunningAgents()).toBe(false);

    // send_message revives done/error entry.
    t.onToolUse('msg-send', 'send_message', { Recipient: 'c-k1', Message: 'keep going' });
    const revived = emitted.at(-1)!.find((x) => x.id === 'tu-k1')!;
    expect(revived.status).toBe('running');
    expect(revived.activity).toBe('Resumed');
    expect(revived.endedAt).toBeUndefined();
    expect(revived.error).toBeUndefined();

    // DB killed marks it error.
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed, not_fully_idle, step_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('c-k1', 'parent-1', 'CASCADE_RUN_STATUS_IDLE', 1, 0, 2);
    db.close();

    nowMs += 1000;
    t.poll();
    expect(emitted.at(-1)!.find((x) => x.id === 'tu-k1')).toMatchObject({ status: 'error', error: 'Killed' });
    t.clear();
  });

  it('onTurnComplete finalizes running entries and clear resets everything', () => {
    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();
    t.onToolUse('tu-1', 'invoke_subagent', { Role: 'Worker' });

    const cLog = transcriptPath(brainDir, 'child-1');
    t.onToolResult('tu-1', '{"conversationId": "child-1"}', false);
    appendJsonl(cLog, { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '"a.ts"' } }] });

    nowMs += 1500;
    t.onTurnComplete();
    const done = emitted.at(-1)![0];
    expect(done.status).toBe('done');
    expect(done.endedAt).toBe(new Date(nowMs).toISOString());
    expect(done.recentTools?.[0].status).toBe('done');

    t.clear();
    expect(emitted.at(-1)).toEqual([]);
    const n = emitted.length;
    t.clear();
    expect(emitted).toHaveLength(n);
  });

  it('startTurn drops non-running entries while keeping running ones', () => {
    const t = makeTracker();
    t.setSessionId('parent-1');
    t.startTurn();
    t.onToolUse('tu-done', 'invoke_subagent', { Role: 'Done' });
    t.onToolResult('tu-done', 'boom', true);
    t.onToolUse('tu-run', 'invoke_subagent', { Role: 'StillRunning' });

    t.startTurn();
    expect(emitted.at(-1)!.map((x) => x.id)).toEqual(['tu-run']);
    t.clear();
  });
});
