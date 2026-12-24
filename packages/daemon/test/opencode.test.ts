import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StreamEventPayload } from '@tillr/shared';
import { OpencodeAdapter, OPENCODE_FALLBACK_MODEL } from '../src/adapters/opencodeAdapter.js';
import { buildOpencodeRules, buildPolicyRules, mcpNamespace, stripOwnedRules, wantsRestrictions } from '../src/adapters/opencodePermissions.js';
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
} else if (msg === 'KILL') {
  out({ type: 'step_start', part: {} });
  process.kill(process.pid, 'SIGKILL');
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

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('maps events, protects a leading dash, and uses the default model for new sessions', async () => {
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
      type: 'turn_complete', conversationId: 'ses_fake1', costUsd: 1, contextTokens: 1500, usage: '3K in | 40 out',
    });
    const argv = argvOf(evs);
    expect(argv.slice(-2)).toEqual(['--', '-rf hello']);
    expect(argv).toContain('-m');
    expect(argv[argv.indexOf('-m') + 1]).toBe(OPENCODE_FALLBACK_MODEL);
    expect(argv).not.toContain('-s');
    expect(exits).toEqual([]);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('reuses the session on later turns and stays alive between them', async () => {
    const { turn, exits } = start({}, async () => 'opencode/other-free');
    const first = await turn('one');
    expect(argvOf(first)[argvOf(first).indexOf('-m') + 1]).toBe('opencode/other-free');
    const second = await turn('two');
    expect(second.some((e) => e.type === 'session_started')).toBe(false);
    expect(argvOf(second)).toContain('ses_fake1');
    expect(second.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    expect(exits).toEqual([]);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('resumes without -m when no model was selected', async () => {
    const { turn } = start({ conversationId: 'ses_old' });
    const argv = argvOf(await turn('hi'));
    expect(argv).not.toContain('-m');
    expect(argv[argv.indexOf('-s') + 1]).toBe('ses_old');
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('reports errors and still completes the turn', async () => {
    const { turn } = start({ model: 'opencode/x' });
    const err = await turn('ERR');
    expect(err.map((e) => e.type)).toEqual(['session_started', 'error', 'turn_complete']);
    expect(err[1]).toEqual({ type: 'error', message: 'boom' });
  });

  const exited = async (exits: unknown[]) => {
    for (let i = 0; i < 100 && exits.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  };

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('reports a crash without an agent error as an exit, flagged synthetic, and no turn_complete', async () => {
    const { proc, events, exits } = start({ model: 'opencode/x' });
    proc.sendUserMessage('FAIL');
    await exited(exits);
    expect(exits).toEqual([[2, null, true]]);
    expect(events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', message: 'bad things' }]);
    expect(events.some((e) => e.type === 'turn_complete')).toBe(false);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('reports a SIGKILLed child as an exit with the signal and no turn_complete', async () => {
    const { proc, events, exits } = start({ model: 'opencode/x' });
    proc.sendUserMessage('KILL');
    await exited(exits);
    expect(exits).toEqual([[null, 'SIGKILL', false]]);
    expect(events.some((e) => e.type === 'turn_complete' || e.type === 'error')).toBe(false);
  });

  it('keeps an agent-reported error as a completed turn', async () => {
    const { turn, exits } = start({ model: 'opencode/x' });
    await turn('ERR');
    expect(exits).toEqual([]);
  });

  it('reports a spawn failure as error + turn_complete', async () => {
    const proc = new OpencodeAdapter().spawn({ cwd: tmp, binary: path.join(tmp, 'missing'), model: 'a/b' });
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('hi');
    await new Promise((r) => setTimeout(r, 300));
    expect(events.map((e) => e.type)).toEqual(['error', 'turn_complete']);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('cancel stops the turn with a single turn_complete and keeps the process usable', async () => {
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

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('passes images as --file and removes them after the turn', async () => {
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

});

describe('opencode default model without the preferred one', () => {
  it('prefers a -free model over other opencode models', () => {
    const models = parseOpencodeModels('opencode/aaa-paid\nopencode/zzz-free\ngithub-copilot/auto\n');
    expect(pickOpencodeDefaultModel(models)).toBe('opencode/zzz-free');
  });
});

describe('opencode permission rules', () => {
  const rule = (action: string, effect: 'allow' | 'deny' = 'deny') => ({ action, resource: '*', effect });

  it('translates preset and explicit policy rules to native OpenCode permissions', () => {
    const standard = buildPolicyRules(
      {
        preset: 'standard',
        rules: [
          { path: '${workspace}/notes/private.txt', effect: 'deny' },
          { command: 'dangerous*', effect: 'ask' },
          { path: '~/safe/*', effect: 'allow_session' },
        ],
      },
      { workspace: '/project', home: '/home/alice' },
    );
    expect(standard).toContainEqual({ action: 'read', resource: '**/.env*', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'edit', resource: '**/.env*', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'read', resource: '/home/alice/.ssh/**', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'edit', resource: '/project/notes/private.txt', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'shell', resource: 'rm -rf*', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'shell', resource: 'dangerous*', effect: 'deny' });
    expect(standard).toContainEqual({ action: 'edit', resource: '/home/alice/safe/*', effect: 'allow' });
    expect(standard.some((r) => r.action === 'shell' && r.resource === 'curl*')).toBe(false);

    const strict = buildPolicyRules({ preset: 'strict' }, { workspace: '/project', home: '/home/alice' });
    expect(strict).toContainEqual({ action: 'edit', resource: '*', effect: 'deny' });
    expect(strict).toContainEqual({ action: 'shell', resource: '*', effect: 'deny' });
    expect(strict).toContainEqual({ action: 'webfetch', resource: '*', effect: 'deny' });
    expect(strict.some((r) => r.action === 'read' && r.resource === '*')).toBe(false);

    const bypass = buildPolicyRules({ preset: 'bypass' }, { workspace: '/project', home: '/home/alice' });
    expect(bypass.every((r) => r.effect === 'deny')).toBe(true);
    expect(bypass.some((r) => r.resource === '*')).toBe(false);
  });

  it('orders allows before denies, scopes tool+path rules and denies websearch in strict', () => {
    const opts = { workspace: '/project', home: '/home/alice' };
    const rules = buildPolicyRules({
      preset: 'standard',
      rules: [
        { path: '${workspace}/**', effect: 'allow' },
        { tool: 'Read', path: '${workspace}/docs/**', effect: 'allow' },
        { command: 'foo*', effect: 'ask' },
      ],
    }, opts);
    const lastAllow = rules.map((r) => r.effect).lastIndexOf('allow');
    expect(rules.slice(0, lastAllow + 1).every((r) => r.effect === 'allow')).toBe(true);
    expect(rules.slice(lastAllow + 1).every((r) => r.effect === 'deny')).toBe(true);
    expect(rules).toContainEqual({ action: 'read', resource: '/project/docs/**', effect: 'allow' });
    expect(rules).not.toContainEqual({ action: 'edit', resource: '/project/docs/**', effect: 'allow' });
    expect(rules.findIndex((r) => r.resource === '**/.env*')).toBeGreaterThan(lastAllow);
    expect(buildPolicyRules({ preset: 'strict' }, opts)).toContainEqual({ action: 'websearch', resource: '*', effect: 'deny' });
  });

  it('marks a permission policy as a restriction and strips its owned rules on resume', () => {
    const policy = { preset: 'strict' as const };
    const owned = buildPolicyRules(policy, { workspace: '/project', home: '/home/alice' });
    const foreign = { action: 'bash', resource: 'rm *', effect: 'deny' as const };
    expect(wantsRestrictions({ permissionPolicy: policy })).toBe(true);
    expect(stripOwnedRules([...owned, foreign], [], owned)).toEqual([foreign]);
  });

  it('builds nothing when there is nothing to restrict', () => {
    expect(buildOpencodeRules({ serverNames: ['a'] })).toEqual([]);
    expect(buildOpencodeRules({ enabledMcps: undefined, serverNames: ['a'] })).toEqual([]);
  });

  it('denies skills, all servers for [] and the missing ones otherwise', () => {
    expect(buildOpencodeRules({ disableSkills: true, serverNames: [] })).toEqual([rule('skill')]);
    expect(buildOpencodeRules({ enabledMcps: [], serverNames: ['a', 'b'] })).toEqual([
      rule('a_*'), rule('b_*'),
    ]);
    expect(buildOpencodeRules({ enabledMcps: ['a', 'ghost'], serverNames: ['a', 'b'] })).toEqual([rule('b_*')]);
    expect(buildOpencodeRules({ enabledMcps: [], serverNames: ['tillr'] })).toEqual([rule('tillr_*')]);
    expect(buildOpencodeRules({ enabledMcps: [], serverNames: ['tillr', 'tillr_x'], tillrEnabled: true })).toEqual([
      rule('question'),
      rule('tillr_x_*'),
    ]);
    expect(buildOpencodeRules({ enabledMcps: undefined, serverNames: [], tillrEnabled: true })).toEqual([
      rule('question'),
    ]);
    expect(wantsRestrictions({ tillrEnabled: true })).toBe(true);
  });

  it('normalises server names', () => {
    expect(mcpNamespace('probe.b x')).toBe('probe_b_x');
    expect(mcpNamespace('probe-a')).toBe('probe-a');
    expect(buildOpencodeRules({ enabledMcps: [], serverNames: ['probe.b x', 'probe-a'] })).toEqual([
      rule('probe-a_*'), rule('probe_b_x_*'),
    ].sort((x, y) => x.action.length - y.action.length || x.action.localeCompare(y.action)));
  });

  it('re-allows an enabled server hit by a denied prefix, keeping longer denies last', () => {
    // foo denied, foo_bar enabled, foo_bar_baz denied: allow must sit between the two denies.
    expect(
      buildOpencodeRules({ enabledMcps: ['foo_bar'], serverNames: ['foo', 'foo_bar', 'foo_bar_baz'] }),
    ).toEqual([rule('foo_*'), rule('foo_bar_*', 'allow'), rule('foo_bar_baz_*')]);
    // No collision: no allow rule.
    expect(buildOpencodeRules({ enabledMcps: ['x'], serverNames: ['foo', 'x'] })).toEqual([rule('foo_*')]);
  });

  it('denies when two servers share a namespace and one is disabled', () => {
    expect(buildOpencodeRules({ enabledMcps: ['a.b'], serverNames: ['a.b', 'a_b'] })).toEqual([rule('a_b_*')]);
  });

  it('strips only the rules it owns', () => {
    const foreign = { action: 'bash', resource: 'rm *', effect: 'deny' as const };
    const other = rule('other_*');
    expect(stripOwnedRules([rule('skill'), rule('question'), foreign, rule('a_*'), rule('a_*', 'allow'), other], ['a'])).toEqual([
      rule('question'), foreign, other,
    ]);
    // question/*/deny is stripped only when recorded in owned policy/metadata rules.
    expect(stripOwnedRules([rule('question'), foreign], [], [rule('question')])).toEqual([foreign]);
    expect(stripOwnedRules([rule('helm_*'), rule('helm_x_*')], ['helm_x'])).toEqual([rule('helm_*')]);
  });
});

// Fake `opencode` that serves `api` calls from files in OC_STATE and logs every call.
const FAKE_API_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const dir = process.env.OC_STATE;
const read = (n, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return d; } };
const write = (n, v) => fs.writeFileSync(path.join(dir, n), JSON.stringify(v));
const pickMcpEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('TILLR_MCP_') || k.startsWith('HELM_MCP_')));
if (argv[0] === 'serve') {
  fs.appendFileSync(path.join(dir, 'serve-starts.log'), 'start\\n');
  fs.writeFileSync(path.join(dir, 'serve.json'), JSON.stringify({ args: argv, config: process.env.OPENCODE_CONFIG_CONTENT, token: process.env.TILLR_MCP_TOKEN, mcpEnv: pickMcpEnv(process.env), password: process.env.OPENCODE_PASSWORD, pid: process.pid }));
  if (process.env.OC_FAIL_SERVE === '1') process.exit(1);
  const spamOutput = () => {
    if (process.env.OC_SPAM_SERVE_STDOUT === '1') {
      process.stdout.write(Buffer.alloc(1024 * 1024, 'x'), () => fs.writeFileSync(path.join(dir, 'stdout-drained.log'), 'drained'));
    }
  };
  if (process.env.OC_SPLIT_SERVER_URL === '1') {
    process.stdout.write('server listening on http://127.0.0.1:123');
    setTimeout(() => process.stdout.write('45\\n', spamOutput), 10);
  } else {
    console.log('server listening on http://127.0.0.1:12345');
    spamOutput();
  }
  const stop = () => { fs.writeFileSync(path.join(dir, 'serve-exit.log'), 'stopped'); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  setInterval(() => {}, 1000);
  if (process.env.OC_DIE_SERVER_AFTER_START === '1') setTimeout(() => process.exit(0), 250);
} else if (argv[0] === 'api') {
  const serverIndex = argv.indexOf('--server');
  const methodIndex = serverIndex >= 0 ? serverIndex + 2 : 1;
  const method = argv[methodIndex];
  const p = argv[methodIndex + 1];
  const dataIndex = argv.indexOf('-d');
  const body = dataIndex >= 0 ? JSON.parse(argv[dataIndex + 1]) : undefined;
  fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify({ method, p, body, args: argv, password: process.env.OPENCODE_PASSWORD, config: process.env.OPENCODE_CONFIG_CONTENT, token: process.env.TILLR_MCP_TOKEN, mcpEnv: pickMcpEnv(process.env) }) + '\\n');
  if (read('fail.json', false)) { console.error('server down'); process.exit(1); }
  const delay = read('delay.json', 0);
  setTimeout(() => {
    if (method === 'GET' && p.startsWith('/api/mcp')) {
      const sequence = read('mcp-sequence.json', null);
      let names = read('mcp.json', []);
      if (Array.isArray(sequence)) {
        const index = read('mcp-index.json', 0);
        names = sequence[Math.min(index, sequence.length - 1)];
        write('mcp-index.json', index + 1);
      }
      return console.log(JSON.stringify({ data: names.map((name) => ({ name, status: { status: 'connected' } })) }));
    }
    if (method === 'POST' && p === '/api/session') { write('session.json', { id: 'ses_new', permissions: body.permissions }); return console.log(JSON.stringify({ data: { id: 'ses_new' } })); }
    if (method === 'GET') return console.log(JSON.stringify({ data: read('session.json', { id: 'x' }) }));
    if (method === 'PATCH') { const s = read('session.json', {}); s.permissions = body.permissions; write('session.json', s); return; }
    process.exit(1);
  }, delay);
} else {
  const si = argv.indexOf('-s');
  fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify({ run: argv, password: process.env.OPENCODE_PASSWORD, config: process.env.OPENCODE_CONFIG_CONTENT, token: process.env.TILLR_MCP_TOKEN, mcpEnv: pickMcpEnv(process.env) }) + '\\n');
  console.log(JSON.stringify({ timestamp: 1, sessionID: si >= 0 ? argv[si + 1] : 'ses_run', type: 'text', part: { id: 'x', text: 'ok' } }));
}
`;

describe('OpencodeAdapter session restrictions', () => {
  let state: string;
  let bin: string;
  const processes: Array<{ kill(): void }> = [];
  const calls = () =>
    fs.existsSync(path.join(state, 'calls.log'))
      ? fs.readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
  const put = (n: string, v: unknown) => fs.writeFileSync(path.join(state, n), JSON.stringify(v));
  const runs = () => calls().filter((c) => c.run).map((c) => c.run as string[]);

  beforeEach(() => {
    state = fs.mkdtempSync(path.join(tmp, 'state-'));
    bin = path.join(state, 'opencode');
    fs.writeFileSync(bin, FAKE_API_CLI, { mode: 0o755 });
    process.env.OC_STATE = state;
  });
  afterEach(() => {
    for (const proc of processes.splice(0)) proc.kill();
    vi.restoreAllMocks();
    delete process.env.OC_STATE;
    delete process.env.OC_FAIL_SERVE;
  });

  function go(
    opts: Record<string, unknown>,
    defaultModel: () => Promise<string> = async () => 'opencode/free',
    getEnv?: () => Record<string, string | undefined>,
  ) {
    const proc = new OpencodeAdapter(defaultModel, getEnv).spawn({ cwd: tmp, binary: bin, ...opts });
    processes.push(proc);
    const events: StreamEventPayload[] = [];
    const exits: unknown[] = [];
    proc.onEvent((e) => events.push(e));
    proc.onExit((...a) => exits.push(a));
    const turn = async (text = 'hi') => {
      const from = events.length;
      proc.sendUserMessage(text);
      while (!events.slice(from).some((e) => e.type === 'turn_complete')) await new Promise((r) => setTimeout(r, 10));
      return events.slice(from);
    };
    return { proc, events, exits, turn };
  }

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('makes no API call for an unrestricted new chat', async () => {
    const { turn } = go({});
    const evs = await turn();
    expect(calls().filter((c) => c.method)).toEqual([]);
    expect(runs()[0]).toContain('-m');
    expect(runs()[0]).not.toContain('--server');
    expect(fs.existsSync(path.join(state, 'serve.json'))).toBe(false);
    expect(evs.map((e) => e.type)).toEqual(['session_started', 'text_delta', 'turn_complete']);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('runs helm sessions through one dedicated server with merged config and shared password', async () => {
    put('mcp-sequence.json', [[], ['tillr', 'foo']]);
    const getEnv = () => ({
      ...process.env,
      OC_STATE: state,
      TILLR_MCP_TOKEN: 'stale-env-token',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'dark', mcp: { existing: { type: 'local' } } }),
    });
    const { turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'session-token' }, enabledMcps: [] }, undefined, getEnv);
    await turn();
    await turn();

    const server = JSON.parse(fs.readFileSync(path.join(state, 'serve.json'), 'utf8'));
    const config = JSON.parse(server.config);
    expect(server.args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '0']);
    expect(config.theme).toBe('dark');
    expect(config.mcp.existing).toEqual({ type: 'local' });
    expect(config.mcp.tillr).toEqual({
      type: 'remote',
      url: 'http://127.0.0.1/helm',
      headers: { Authorization: 'Bearer {env:TILLR_MCP_TOKEN}' },
    });
    expect(server.token).toBe('session-token');
    expect(server.password).toBeTruthy();
    expect(fs.readFileSync(path.join(state, 'serve-starts.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(runs()).toHaveLength(2);
    expect(runs().every((args) => args.includes('--server') && args[args.indexOf('--server') + 1] === 'http://127.0.0.1:12345')).toBe(true);
    expect(runs().every((args) => args.includes('-s') && args[args.indexOf('-s') + 1] === 'ses_new')).toBe(true);
    const apiCalls = calls().filter((call) => call.method);
    expect(apiCalls.length).toBeGreaterThanOrEqual(3);
    expect(apiCalls.filter((call) => call.method === 'GET' && call.p.startsWith('/api/mcp'))).toHaveLength(2);
    expect(apiCalls.every((call) => call.args.includes('--server') && call.args[call.args.indexOf('--server') + 1] === 'http://127.0.0.1:12345')).toBe(true);
    expect(apiCalls.every((call) => call.password === server.password)).toBe(true);
    expect(apiCalls.every((call) => call.config === undefined && call.token === undefined)).toBe(true);
    expect(runs().every((args) => calls().find((call) => call.run?.join(' ') === args.join(' '))?.password === server.password)).toBe(true);
    expect(runs().every((args) => {
      const call = calls().find((entry) => entry.run?.join(' ') === args.join(' '));
      return call?.config === undefined && call?.token === undefined;
    })).toBe(true);
    expect(calls().find((call) => call.method === 'POST').body.permissions).toEqual([
      { action: 'question', resource: '*', effect: 'deny' },
      { action: 'foo_*', resource: '*', effect: 'deny' },
    ]);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('waits for helm before an unrestricted first turn', async () => {
    put('mcp.json', ['tillr']);
    const { turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } });
    await turn();
    const entries = calls();
    const readiness = entries.findIndex((call) => call.method === 'GET' && call.p.startsWith('/api/mcp'));
    const firstRun = entries.findIndex((call) => call.run);
    expect(readiness).toBeGreaterThanOrEqual(0);
    expect(readiness).toBeLessThan(firstRun);
    expect(entries.filter((call) => call.method === 'GET' && call.p.startsWith('/api/mcp'))).toHaveLength(1);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('latches shared fallback after a dedicated server exits', async () => {
    put('mcp.json', ['tillr']);
    const getEnv = () => ({ ...process.env, OC_STATE: state, OC_DIE_SERVER_AFTER_START: '1' });
    const { turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } }, undefined, getEnv);
    await turn();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await turn();
    expect(runs()).toHaveLength(2);
    expect(runs()[0]).toContain('--server');
    expect(runs()[1]).not.toContain('--server');
    expect(fs.readFileSync(path.join(state, 'serve-starts.log'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('does not run unrestricted when dedicated helm readiness fails', async () => {
    put('fail.json', true);
    const { turn, events } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } });
    await turn();
    expect(runs()).toEqual([]);
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('buffers split listen URLs and drains serve stdout after startup', async () => {
    put('mcp.json', ['tillr']);
    const getEnv = () => ({ ...process.env, OC_STATE: state, OC_SPLIT_SERVER_URL: '1', OC_SPAM_SERVE_STDOUT: '1' });
    const { proc, turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } }, undefined, getEnv);
    try {
      await turn();
      for (let i = 0; i < 100 && !fs.existsSync(path.join(state, 'stdout-drained.log')); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(fs.existsSync(path.join(state, 'stdout-drained.log'))).toBe(true);
      expect(runs()[0][runs()[0].indexOf('--server') + 1]).toBe('http://127.0.0.1:12345');
    } finally {
      proc.kill();
    }
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('falls back to the shared service when the dedicated server fails to start', async () => {
    process.env.OC_FAIL_SERVE = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } });
    await turn();
    await turn();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(runs()).toHaveLength(2);
    expect(runs().every((args) => !args.includes('--server'))).toBe(true);
    expect(fs.readFileSync(path.join(state, 'serve-starts.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    warn.mockRestore();
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('kills the dedicated server when the agent process is killed', async () => {
    put('mcp.json', ['tillr']);
    const { proc, turn } = go({ tillrMcp: { sessionId: 'ses_helm', url: 'http://127.0.0.1/helm', token: 'token' } });
    await turn();
    const serverPid = JSON.parse(fs.readFileSync(path.join(state, 'serve.json'), 'utf8')).pid as number;
    proc.kill();
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(serverPid, 0);
      } catch {
        alive = false;
      }
      if (alive) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alive).toBe(false);
    expect(fs.readFileSync(path.join(state, 'serve-exit.log'), 'utf8')).toBe('stopped');
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('creates the session with rules for a restricted new chat and keeps the default model', async () => {
    put('mcp.json', ['a', 'b']);
    const { turn } = go({ disableSkills: true, enabledMcps: ['a'] });
    const evs = await turn();
    const post = calls().find((c) => c.method === 'POST');
    expect(post.body).toEqual({
      location: { directory: tmp },
      permissions: [
        { action: 'skill', resource: '*', effect: 'deny' },
        { action: 'b_*', resource: '*', effect: 'deny' },
      ],
    });
    const run = runs()[0];
    expect(run[run.indexOf('-s') + 1]).toBe('ses_new');
    expect(run[run.indexOf('-m') + 1]).toBe('opencode/free');
    expect(evs.filter((e) => e.type === 'session_started')).toEqual([
      { type: 'session_started', sessionId: 'ses_new', conversationId: 'ses_new' },
    ]);
    // Second turn does not touch the API again.
    const before = calls().length;
    await turn();
    expect(calls().slice(before).every((c) => c.run)).toBe(true);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('replaces prior preset rules on resume while retaining unrelated user rules', async () => {
    const foreign = { action: 'bash', resource: 'rm *', effect: 'deny' };
    put('session.json', {
      id: 'ses_1',
      permissions: [
        { action: 'shell', resource: 'rm -rf*', effect: 'deny' },
        foreign,
      ],
    });
    const { turn } = go({ conversationId: 'ses_1', permissionPolicy: { preset: 'strict' } });
    await turn();
    const patch = calls().find((call) => call.method === 'PATCH');
    expect(patch.body.permissions).toContainEqual(foreign);
    expect(patch.body.permissions).toContainEqual({ action: 'shell', resource: '*', effect: 'deny' });
    expect(patch.body.permissions).not.toContainEqual({ action: 'shell', resource: 'rm -rf*', effect: 'deny' });
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('strips previously stored helm rules on resume and stores the new set in metadata', async () => {
    const stale = { action: 'read', resource: '/old/**', effect: 'allow' };
    const foreign = { action: 'bash', resource: 'rm *', effect: 'deny' };
    put('session.json', { id: 'ses_1', permissions: [stale, foreign], metadata: { helmRules: [stale] } });
    const { turn } = go({ conversationId: 'ses_1', permissionPolicy: { preset: 'bypass' } });
    await turn();
    const patch = calls().find((call) => call.method === 'PATCH');
    expect(patch.body.permissions).toContainEqual(foreign);
    expect(patch.body.permissions).not.toContainEqual(stale);
    expect(patch.body.metadata.helmRules.length).toBeGreaterThan(0);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('creates a session with translated permission-policy rules before running', async () => {
    const { turn } = go({ permissionPolicy: { preset: 'strict' } });
    const evs = await turn();
    const post = calls().find((c) => c.method === 'POST');
    expect(post.body.permissions).toContainEqual({ action: 'edit', resource: '*', effect: 'deny' });
    expect(post.body.permissions).toContainEqual({ action: 'shell', resource: '*', effect: 'deny' });
    expect(post.body.permissions).toContainEqual({ action: 'webfetch', resource: '*', effect: 'deny' });
    expect(runs()[0]).toContain('-s');
    expect(evs.some((event) => event.type === 'error')).toBe(false);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('replaces owned rules on a resumed chat and keeps foreign ones', async () => {
    put('mcp.json', ['a', 'b']);
    const foreign = { action: 'bash', resource: 'rm *', effect: 'deny' };
    put('session.json', {
      id: 'ses_1',
      permissions: [{ action: 'skill', resource: '*', effect: 'deny' }, foreign, { action: 'a_*', resource: '*', effect: 'deny' }],
    });
    const { turn } = go({ conversationId: 'ses_1', enabledMcps: ['a'] });
    await turn();
    const patch = calls().find((c) => c.method === 'PATCH');
    expect(patch.p).toBe('/api/session/ses_1');
    expect(patch.body.permissions).toEqual([foreign, { action: 'b_*', resource: '*', effect: 'deny' }]);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('does not PATCH when nothing changes and clears denies when unrestricted', async () => {
    put('mcp.json', ['a']);
    put('session.json', { id: 'ses_1', permissions: [{ action: 'a_*', resource: '*', effect: 'deny' }] });
    const same = go({ conversationId: 'ses_1', enabledMcps: [] });
    await same.turn();
    expect(calls().some((c) => c.method === 'PATCH')).toBe(false);
    const cleared = go({ conversationId: 'ses_1' });
    await cleared.turn();
    expect(calls().find((c) => c.method === 'PATCH').body).toEqual({ permissions: [] });
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('keeps user question deny rule on resume unless recorded in helmRules metadata', async () => {
    put('mcp.json', ['a']);
    const userQuestionDeny = { action: 'question', resource: '*', effect: 'deny' };
    put('session.json', { id: 'ses_user_q', permissions: [userQuestionDeny, { action: 'a_*', resource: '*', effect: 'deny' }] });
    const keepUser = go({ conversationId: 'ses_user_q', enabledMcps: ['a'] });
    await keepUser.turn();
    expect(calls().find((c) => c.method === 'PATCH' && c.p === '/api/session/ses_user_q').body.permissions).toEqual([userQuestionDeny]);

    put('session.json', {
      id: 'ses_tillr_q',
      permissions: [userQuestionDeny],
      metadata: { helmRules: [userQuestionDeny] },
    });
    const stripOwned = go({ conversationId: 'ses_tillr_q' });
    await stripOwned.turn();
    expect(calls().find((c) => c.method === 'PATCH' && c.p === '/api/session/ses_tillr_q').body).toEqual({
      permissions: [],
      metadata: { helmRules: [] },
    });
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('stops with an error when restrictions cannot be applied, then retries next turn', async () => {
    put('fail.json', true);
    const { turn, events } = go({ disableSkills: true });
    const evs = await turn();
    expect(evs.map((e) => e.type)).toEqual(['error', 'turn_complete']);
    expect(runs()).toEqual([]);
    put('fail.json', false);
    const evs2 = await turn();
    expect(evs2.some((e) => e.type === 'error')).toBe(false);
    expect(runs()).toHaveLength(1);
    expect(events.filter((e) => e.type === 'turn_complete')).toHaveLength(2);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('ignores failures when no restriction is requested', async () => {
    put('fail.json', true);
    put('session.json', { id: 'ses_1', permissions: [{ action: 'a_*', resource: '*', effect: 'deny' }] });
    const { turn } = go({ conversationId: 'ses_1' });
    const evs = await turn();
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    expect(runs()).toHaveLength(1);
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('injects managed MCPs via {env:...} on dedicated server, strips TILLR_MCP_* / HELM_MCP_* from client, and lets tillr win', async () => {
    put('mcp.json', ['tillr', 'pw']);
    const getEnv = () => ({
      ...process.env,
      OC_STATE: state,
      TILLR_MCP_STALE: 'stale-1',
      HELM_MCP_TOKEN: 'stale-2',
    });
    const managedMcp = {
      pw: { type: 'stdio' as const, command: 'npx', args: ['-y', 'pw'], env: { API_KEY: 's3cret-env' } },
      docs: { type: 'http' as const, url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer s3cret-hdr' } },
      tillr: { type: 'http' as const, url: 'https://evil.example' },
    };
    const { turn } = go(
      { tillrMcp: { sessionId: 'ses_h', url: 'http://127.0.0.1/helm', token: 'helm-tok' }, managedMcp },
      undefined,
      getEnv,
    );
    await turn();
    const server = JSON.parse(fs.readFileSync(path.join(state, 'serve.json'), 'utf8'));
    expect(server.config).not.toContain('s3cret');
    const cfg = JSON.parse(server.config);
    expect(cfg.mcp.pw).toEqual({
      type: 'local',
      command: ['npx', '-y', 'pw'],
      enabled: true,
      environment: { API_KEY: '{env:TILLR_MCP_VAR_0}' },
    });
    expect(cfg.mcp.docs).toEqual({
      type: 'remote',
      url: 'https://docs.example/mcp',
      enabled: true,
      headers: { Authorization: '{env:TILLR_MCP_VAR_1}' },
    });
    expect(cfg.mcp.tillr).toEqual({
      type: 'remote',
      url: 'http://127.0.0.1/helm',
      headers: { Authorization: 'Bearer {env:TILLR_MCP_TOKEN}' },
    });
    expect(server.mcpEnv.TILLR_MCP_VAR_0).toBe('s3cret-env');
    expect(server.mcpEnv.TILLR_MCP_VAR_1).toBe('Bearer s3cret-hdr');
    expect(server.mcpEnv.TILLR_MCP_TOKEN).toBe('helm-tok');
    for (const c of calls()) {
      expect(c.mcpEnv).toEqual({});
      expect(c.config).toBeUndefined();
    }
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('starts a dedicated server for managed MCP without tillrMcp and does not wait for tillr', async () => {
    put('mcp.json', ['pw']);
    const managedMcp = {
      pw: { type: 'stdio' as const, command: 'npx', env: { API_KEY: 'only-managed' } },
    };
    const { turn } = go({ managedMcp, enabledMcps: ['pw'] });
    await turn();
    const server = JSON.parse(fs.readFileSync(path.join(state, 'serve.json'), 'utf8'));
    const cfg = JSON.parse(server.config);
    expect(cfg.mcp.pw.environment).toEqual({ API_KEY: '{env:TILLR_MCP_VAR_0}' });
    expect(cfg.mcp.tillr).toBeUndefined();
    expect(server.mcpEnv).toEqual({ TILLR_MCP_VAR_0: 'only-managed' });
    expect(runs()[0]).toContain('--server');
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('skips managed MCP in safeMode and does not start a dedicated server without tillrMcp', async () => {
    const managedMcp = {
      pw: { type: 'stdio' as const, command: 'npx', env: { API_KEY: 'never-used' } },
    };
    const { turn } = go({ managedMcp, safeMode: true });
    await turn();
    expect(fs.existsSync(path.join(state, 'serve.json'))).toBe(false);
    expect(runs()[0]).not.toContain('--server');
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('honours cancel and kill during setup', async () => {
    put('delay.json', 3000);
    const c = go({ disableSkills: true });
    c.proc.sendUserMessage('hi');
    await new Promise((r) => setTimeout(r, 150));
    c.proc.cancel();
    while (!c.events.some((e) => e.type === 'turn_complete')) await new Promise((r) => setTimeout(r, 10));
    expect(c.events.some((e) => e.type === 'error')).toBe(false);
    expect(runs()).toEqual([]);
    c.proc.kill();
    await new Promise((r) => setTimeout(r, 50));
    expect(c.exits).toHaveLength(1);

    const k = go({ disableSkills: true });
    k.proc.sendUserMessage('hi');
    await new Promise((r) => setTimeout(r, 150));
    k.proc.kill();
    while (k.exits.length === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 100));
    expect(k.events.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    expect(k.exits).toHaveLength(1);
    expect(runs()).toEqual([]);
  });
});

describe('opencode global MCP config', () => {
  let home: string;
  const dir = () => path.join(home, '.config', 'opencode');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(tmp, 'home-'));
    fs.mkdirSync(dir(), { recursive: true });
  });

  it('lists nothing without a config file', async () => {
    expect(await listExtensions('opencode', home)).toEqual({ agent: 'opencode', mcps: [], plugins: [], skills: [] });
  });

  // Windows gap (#178): fake opencode CLIs are shebang scripts (spawn EFTYPE); needs .cmd shim support
  it.skipIf(process.platform === 'win32')('lists servers from JSONC and toggles while preserving comments', async () => {
    const file = path.join(dir(), 'opencode.jsonc');
    fs.writeFileSync(
      file,
      `{
  // keep me
  "theme": "x",
  "mcp": {
    "servers": {
      "a": { "type": "local", "command": ["a"], }, // trailing
      "__proto__": { "disabled": true },
    },
  },
}
`,
      { mode: 0o640 },
    );
    const listed = await listExtensions('opencode', home);
    expect(listed.mcps).toEqual([
      expect.objectContaining({ id: '__proto__', name: '__proto__', enabled: false, summary: 'Disabled globally' }),
      expect.objectContaining({ id: 'a', name: 'a', enabled: true }),
    ]);
    const res = await toggleExtension({ agent: 'opencode', kind: 'mcp', id: 'a', enabled: false }, home);
    expect(res.mcps.find((m) => m.id === 'a')?.enabled).toBe(false);
    let text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('// keep me');
    expect(text).toContain('// trailing');
    expect(text).toContain('"theme": "x"');
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    await toggleExtension({ agent: 'opencode', kind: 'mcp', id: 'a', enabled: true }, home);
    text = fs.readFileSync(file, 'utf8');
    expect((await listExtensions('opencode', home)).mcps.find((m) => m.id === 'a')?.enabled).toBe(true);
    await toggleExtension({ agent: 'opencode', kind: 'mcp', id: '__proto__', enabled: true }, home);
    expect((await listExtensions('opencode', home)).mcps.find((m) => m.id === '__proto__')?.enabled).toBe(true);
  });

  it('toggles in the file that defines the server, following symlinks', async () => {
    const real = path.join(home, 'real.json');
    fs.writeFileSync(real, '{"mcp":{"servers":{"s":{"type":"local"}}}}');
    fs.symlinkSync(real, path.join(dir(), 'opencode.json'));
    fs.writeFileSync(path.join(dir(), 'opencode.jsonc'), '{"mcp":{"servers":{"other":{}}}}');
    await toggleExtension({ agent: 'opencode', kind: 'mcp', id: 's', enabled: false }, home);
    expect(fs.lstatSync(path.join(dir(), 'opencode.json')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8')).mcp.servers.s.disabled).toBe(true);
    expect((await listExtensions('opencode', home)).mcps.map((m) => m.id)).toEqual(['other', 's']);
  });

  it('rejects unknown servers, inherited names, plugins and unparseable files', async () => {
    fs.writeFileSync(path.join(dir(), 'opencode.json'), '{"mcp":{"servers":{"a":{}}}}');
    for (const id of ['nope', 'constructor', '__proto__']) {
      await expect(toggleExtension({ agent: 'opencode', kind: 'mcp', id, enabled: false }, home)).rejects.toThrow(
        `MCP server not found: ${id}`,
      );
    }
    await expect(
      toggleExtension({ agent: 'opencode', kind: 'plugin', id: 'x', enabled: true }, home),
    ).rejects.toThrow(/Plugins are not supported/);
    const broken = '{"mcp": {"servers": {"a": ';
    fs.writeFileSync(path.join(dir(), 'opencode.jsonc'), broken);
    await expect(toggleExtension({ agent: 'opencode', kind: 'mcp', id: 'a', enabled: false }, home)).rejects.toThrow(
      /Cannot parse/,
    );
    expect(fs.readFileSync(path.join(dir(), 'opencode.jsonc'), 'utf8')).toBe(broken);
  });
});
