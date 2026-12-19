import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StreamEventPayload } from '@shellgui/shared';
import { OpencodeAdapter, OPENCODE_FALLBACK_MODEL } from '../src/adapters/opencodeAdapter.js';
import { parseOpencodeModels, pickOpencodeDefaultModel } from '../src/models.js';
import { isAgentType } from '../src/agents.js';
import { isValidConversationId, listAllConversations } from '../src/history/index.js';
import {
  listOpencodeConversations,
  readOpencodeConversation,
} from '../src/history/opencodeHistory.js';
import { listExtensions, toggleExtension } from '../src/extensions.js';

let tmp: string;
let fake: string;

// Fake `opencode`: the message decides the behaviour; by default it echoes its argv as text.
const FAKE_CLI = `#!/usr/bin/env node
const argv = process.argv.slice(2);
const msg = argv[argv.length - 1];
const si = argv.indexOf('-s');
const sid = si >= 0 ? argv[si + 1] : 'ses_fake1';
const out = (o) => console.log(JSON.stringify({ timestamp: 1, sessionID: sid, ...o }));
const fin = (reason) => out({ type: 'step_finish', part: { reason, cost: 0.5, tokens: { input: 1000, output: 20, reasoning: 0, cache: { read: 500, write: 0 } } } });
if (msg === 'SLEEP') {
  out({ type: 'step_start', part: {} });
  process.on('SIGINT', () => process.exit(130));
  setInterval(() => {}, 1000);
} else if (msg === 'ERR') {
  out({ type: 'error', error: { type: 'UnknownError', message: 'boom' } });
  process.exit(1);
} else if (msg === 'FAIL') {
  console.error('  bad things  ');
  process.exit(2);
} else {
  out({ type: 'step_start', part: {} });
  out({ type: 'reasoning', part: { id: 'r1', text: 'thinking' } });
  out({ type: 'tool_use', part: { id: 't1', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt' } } });
  out({ type: 'tool_use', part: { id: 't2', tool: 'read', state: { status: 'error', input: {}, error: 'nope' } } });
  fin('tool-calls');
  out({ type: 'text', part: { id: 'x1', text: 'first' } });
  out({ type: 'text', part: { id: 'x2', text: JSON.stringify(argv) } });
  out({ type: 'background_wait', part: {} });
  fin('stop');
}
`;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-test-'));
  fake = path.join(tmp, 'opencode');
  fs.writeFileSync(fake, FAKE_CLI, { mode: 0o755 });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function start(opts: { model?: string; conversationId?: string } = {}, defaultModel?: () => Promise<string>) {
  const proc = new OpencodeAdapter(defaultModel).spawn({ cwd: tmp, binary: fake, ...opts });
  const events: StreamEventPayload[] = [];
  const exits: unknown[] = [];
  proc.onEvent((e) => events.push(e));
  proc.onExit((...a) => exits.push(a));
  const turn = (text: string) =>
    new Promise<StreamEventPayload[]>((resolve) => {
      const from = events.length;
      const check = setInterval(() => {
        if (events.slice(from).some((e) => e.type === 'turn_complete')) {
          clearInterval(check);
          resolve(events.slice(from));
        }
      }, 10);
      proc.sendUserMessage(text);
    });
  return { proc, events, exits, turn };
}

const argvOf = (evs: StreamEventPayload[]) =>
  JSON.parse(
    evs.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('').split('\n\n')[1],
  ) as string[];

describe('OpencodeAdapter', () => {
  it('builds turn args', () => {
    const a = new OpencodeAdapter();
    expect(a.buildArgs({ cwd: '/x' })).toEqual(['run', '--format', 'json', '--thinking', '--auto']);
    expect(a.buildArgs({ cwd: '/x', model: 'opencode/m', conversationId: 'ses_1' })).toEqual([
      'run', '--format', 'json', '--thinking', '--auto', '-m', 'opencode/m', '-s', 'ses_1',
    ]);
  });

  it('maps events, protects a leading dash, and uses the default model for new sessions', async () => {
    const { turn, exits } = start();
    const evs = await turn('-rf hello');
    expect(evs.map((e) => e.type)).toEqual([
      'session_started', 'thinking_delta', 'tool_use', 'tool_result', 'tool_use', 'tool_result',
      'text_delta', 'text_delta', 'turn_complete',
    ]);
    expect(evs[3]).toEqual({ type: 'tool_result', id: 't1', output: 'a.txt' });
    expect(evs[5]).toEqual({ type: 'tool_result', id: 't2', output: 'nope', isError: true });
    expect(evs[6]).toEqual({ type: 'text_delta', text: 'first' });
    expect((evs[7] as { text: string }).text.startsWith('\n\n')).toBe(true);
    expect(evs[8]).toEqual({
      type: 'turn_complete', conversationId: 'ses_fake1', costUsd: 1, usage: '3K in | 40 out',
    });
    const argv = argvOf(evs);
    expect(argv.slice(-2)).toEqual(['--', '-rf hello']);
    expect(argv).toContain('-m');
    expect(argv[argv.indexOf('-m') + 1]).toBe(OPENCODE_FALLBACK_MODEL);
    expect(argv).not.toContain('-s');
    expect(exits).toEqual([]);
  });

  it('reuses the session on later turns and stays alive between them', async () => {
    const { turn, exits } = start({}, async () => 'opencode/other-free');
    const first = await turn('one');
    expect(argvOf(first)[argvOf(first).indexOf('-m') + 1]).toBe('opencode/other-free');
    const second = await turn('two');
    expect(second.some((e) => e.type === 'session_started')).toBe(false);
    expect(argvOf(second)).toContain('ses_fake1');
    expect(second.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    expect(exits).toEqual([]);
  });

  it('resumes without -m when no model was selected', async () => {
    const { turn } = start({ conversationId: 'ses_old' });
    const argv = argvOf(await turn('hi'));
    expect(argv).not.toContain('-m');
    expect(argv[argv.indexOf('-s') + 1]).toBe('ses_old');
  });

  it('reports errors and still completes the turn', async () => {
    const { turn } = start({ model: 'opencode/x' });
    const err = await turn('ERR');
    expect(err.map((e) => e.type)).toEqual(['session_started', 'error', 'turn_complete']);
    expect(err[1]).toEqual({ type: 'error', message: 'boom' });
    const fail = await turn('FAIL');
    expect(fail.filter((e) => e.type === 'error')).toEqual([{ type: 'error', message: 'bad things' }]);
    expect(fail.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
  });

  it('reports a spawn failure as error + turn_complete', async () => {
    const proc = new OpencodeAdapter().spawn({ cwd: tmp, binary: path.join(tmp, 'missing'), model: 'a/b' });
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('hi');
    await new Promise((r) => setTimeout(r, 300));
    expect(events.map((e) => e.type)).toEqual(['error', 'turn_complete']);
  });

  it('cancel stops the turn with a single turn_complete and keeps the process usable', async () => {
    const { proc, turn, events, exits } = start({ model: 'opencode/x' });
    const pendingTurn = turn('SLEEP');
    await new Promise((r) => setTimeout(r, 300));
    proc.cancel();
    const evs = await pendingTurn;
    expect(evs.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    expect(exits).toEqual([]);
    await turn('again');
    expect(events.filter((e) => e.type === 'turn_complete')).toHaveLength(2);
  });

  it('kill terminates a running turn and reports the exit once', async () => {
    const { proc, turn, exits } = start({ model: 'opencode/x' });
    const pendingTurn = turn('SLEEP');
    await new Promise((r) => setTimeout(r, 300));
    proc.kill();
    await pendingTurn;
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toHaveLength(1);
    proc.sendUserMessage('ignored');
  });

  it('passes images as --file and removes them after the turn', async () => {
    const proc = new OpencodeAdapter().spawn({ cwd: tmp, binary: fake, model: 'a/b' });
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('see', [{ name: 'p.png', mimeType: 'image/png', dataBase64: 'aGk=' }]);
    await new Promise((r) => setTimeout(r, 400));
    const argv = argvOf(events);
    const file = argv[argv.indexOf('--file') + 1];
    expect(file.endsWith('p.png')).toBe(true);
    expect(argv.indexOf('--file')).toBeLessThan(argv.indexOf('--'));
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('opencode models', () => {
  const out = [
    'cloudflare-ai-gateway/gpt-5',
    'github-copilot/auto',
    'opencode/big-pickle',
    'opencode/deepseek-v4.1-flash-free',
    'some line with spaces',
    'opencode/',
  ].join('\n');

  it('keeps only opencode/ and github-copilot/ with readable labels', () => {
    expect(parseOpencodeModels(out)).toEqual([
      { value: 'github-copilot/auto', label: 'Auto', group: 'GitHub Copilot', efforts: [] },
      { value: 'opencode/big-pickle', label: 'Big Pickle', group: 'OpenCode free', efforts: [] },
      { value: 'opencode/deepseek-v4.1-flash-free', label: 'Deepseek V4.1 Flash', group: 'OpenCode free', efforts: [] },
    ]);
  });

  it('defaults to the free deepseek model, else the first opencode/ one', () => {
    const models = parseOpencodeModels(out);
    expect(pickOpencodeDefaultModel(models)).toBe('opencode/deepseek-v4.1-flash-free');
    expect(pickOpencodeDefaultModel(models.filter((m) => m.value !== 'opencode/deepseek-v4.1-flash-free'))).toBe(
      'opencode/big-pickle',
    );
    expect(pickOpencodeDefaultModel(models.filter((m) => m.group === 'GitHub Copilot'))).toBe(
      'opencode/deepseek-v4.1-flash-free',
    );
  });
});

describe('opencode history', () => {
  let dbPath: string;
  beforeAll(() => {
    dbPath = path.join(tmp, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_updated INTEGER NOT NULL, time_archived INTEGER);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);`);
    const s = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?)');
    s.run('ses_old', null, '/p/a', 'Old', 1000, null);
    s.run('ses_new', null, '/p/b', null, 2000, null);
    s.run('ses_child', 'ses_new', '/p/b', 'Child', 3000, null);
    s.run('ses_arch', null, '/p/c', 'Archived', 4000, 4001);
    const m = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)');
    const j = JSON.stringify;
    m.run('m1', 'ses_new', 'user', 1, 1000, j({ text: 'hello', files: [] }));
    m.run('m2', 'ses_new', 'assistant', 2, 1001, j({ content: [
      { type: 'reasoning', text: 'hmm' },
      { type: 'tool', id: 'c1', name: 'bash', state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.txt' }] } },
      { type: 'tool', id: 'c2', name: 'read', state: { status: 'error', input: {}, content: [] } },
    ] }));
    m.run('m3', 'ses_new', 'assistant', 3, 1002, j({ content: [{ type: 'text', text: 'done' }] }));
    m.run('m6', 'ses_old', 'assistant', 2, 1001, j({ content: [] }));
    db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?)').run('m6', 'ses_old', 0, 'text', j({ type: 'text', text: 'from parts' }));
    m.run('m4', 'ses_new', 'idle', 4, 1003, j({}));
    m.run('m5', 'ses_new', 'user', 5, 1004, j({ text: 'again', files: [] }));
    db.close();
  });

  it('lists top-level, non-archived sessions newest first', async () => {
    const list = await listOpencodeConversations(dbPath, new Set(['ses_old']));
    expect(list.map((c) => [c.id, c.title, c.cwd, c.running, c.agent])).toEqual([
      ['ses_new', 'Untitled', '/p/b', false, 'opencode'],
      ['ses_old', 'Old', '/p/a', true, 'opencode'],
    ]);
    expect(list[0].updatedAt).toBe(new Date(2000).toISOString());
  });

  it('maps messages, merging the steps of one reply', async () => {
    const msgs = await readOpencodeConversation('ses_new', dbPath);
    expect(msgs.map((x) => [x.role, x.text])).toEqual([['user', 'hello'], ['assistant', 'done'], ['user', 'again']]);
    const a = msgs[1];
    expect(a.thinking).toBe('hmm');
    expect(a.toolCalls).toEqual([
      { id: 'c1', name: 'bash', input: { command: 'ls' }, output: 'a.txt', status: 'done' },
      { id: 'c2', name: 'read', input: {}, output: '', status: 'error' },
    ]);
    expect(a.parts).toEqual([{ type: 'tool', toolId: 'c1' }, { type: 'tool', toolId: 'c2' }, { type: 'text', text: 'done' }]);
  });

  it('reads reply blocks from session_part when the message row has none', async () => {
    const msgs = await readOpencodeConversation('ses_old', dbPath);
    expect(msgs.map((x) => [x.role, x.text])).toEqual([['assistant', 'from parts']]);
  });

  it('returns empty results for a missing or incompatible database', async () => {
    expect(await listOpencodeConversations(path.join(tmp, 'nope.db'))).toEqual([]);
    expect(await readOpencodeConversation('ses_new', path.join(tmp, 'nope.db'))).toEqual([]);
    const bad = path.join(tmp, 'bad.db');
    fs.writeFileSync(bad, 'not a database');
    expect(await listOpencodeConversations(bad)).toEqual([]);
    const all = await listAllConversations({
      brainDir: path.join(tmp, 'no-brain'),
      claudeProjectsDir: path.join(tmp, 'no-claude'),
      opencodeDbPath: bad,
    });
    expect(all).toEqual([]);
  });

  it('lists opencode conversations through listAllConversations', async () => {
    const all = await listAllConversations({
      agent: 'opencode',
      opencodeDbPath: dbPath,
    });
    expect(all.map((c) => c.id)).toEqual(['ses_new', 'ses_old']);
  });

  it('accepts opencode session ids and rejects unsafe ones', () => {
    expect(isValidConversationId('ses_d6facd15fffeqCE8mNxuMDTFMr')).toBe(true);
    expect(isValidConversationId('../etc')).toBe(false);
    expect(isValidConversationId('a/b')).toBe(false);
  });
});

describe('opencode agent plumbing', () => {
  it('recognizes agent types', () => {
    expect(isAgentType('opencode')).toBe(true);
    expect(isAgentType('agy')).toBe(true);
    expect(isAgentType('gemini')).toBe(false);
    expect(isAgentType(undefined)).toBe(false);
  });

  it('returns empty extensions and rejects toggles', async () => {
    expect(await listExtensions('opencode')).toEqual({ agent: 'opencode', mcps: [], plugins: [] });
    await expect(
      toggleExtension({ agent: 'opencode', kind: 'plugin', id: 'x', enabled: true }),
    ).rejects.toThrow(/not supported for opencode/);
  });
});

describe('opencode default model without the preferred one', () => {
  it('prefers a -free model over other opencode models', () => {
    const models = parseOpencodeModels('opencode/aaa-paid\nopencode/zzz-free\ngithub-copilot/auto\n');
    expect(pickOpencodeDefaultModel(models)).toBe('opencode/zzz-free');
  });
});
