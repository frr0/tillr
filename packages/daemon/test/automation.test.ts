import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { HelmChatRegistry } from '../src/helmChats.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import {
  classifyAutomated,
  isReviewerPrompt,
  listAllConversations,
  readAgyParentIds,
  type AutomationContext,
  type AutomationSignals,
} from '../src/history/index.js';

const SINCE = Date.parse('2026-12-01T00:00:00Z');
const none: AutomationSignals = { reviewerPrompt: false };

function ctx(over: Partial<AutomationContext> = {}): AutomationContext {
  return {
    registered: new Set(),
    since: SINCE,
    live: new Set(),
    agyParents: new Set(),
    tmpDir: '/tmp',
    ...over,
  };
}

describe('isReviewerPrompt', () => {
  it('matches review prompts with an optional /plan prefix', () => {
    expect(isReviewerPrompt('You are an independent reviewer of this diff')).toBe(true);
    expect(isReviewerPrompt('/plan You are an independent code reviewer.')).toBe(true);
    expect(isReviewerPrompt('  you are an Independent Reviewer')).toBe(true);
    expect(isReviewerPrompt('Please act. You are an independent reviewer')).toBe(false);
    expect(isReviewerPrompt('You are an independent reviewers')).toBe(false);
  });
});

describe('classifyAutomated', () => {
  const sdk = (firstTimestamp: string): AutomationSignals => ({
    reviewerPrompt: false,
    entrypoint: 'sdk-cli',
    firstTimestamp,
  });
  const base = { id: 'x', cwd: '/home/u/proj' };

  it('keeps a registered, live chat visible even if it would match other rules', () => {
    const c = ctx({
      registered: new Set(['x']),
      live: new Set(['x']),
      agyParents: new Set(['x']),
    });
    expect(
      classifyAutomated({ ...base, agent: 'agy', signals: { reviewerPrompt: true } }, c),
    ).toBe(false);
  });

  it('flags agy chats with a parent, and reviewer prompts for agy and claude', () => {
    expect(
      classifyAutomated({ ...base, agent: 'agy', signals: none }, ctx({ agyParents: new Set(['x']) })),
    ).toBe(true);
    expect(classifyAutomated({ ...base, agent: 'agy', signals: none }, ctx())).toBe(false);
    for (const agent of ['agy', 'claude'] as const) {
      expect(classifyAutomated({ ...base, agent, signals: { reviewerPrompt: true } }, ctx())).toBe(true);
    }
    expect(
      classifyAutomated({ ...base, agent: 'opencode', signals: { reviewerPrompt: true } }, ctx()),
    ).toBe(false);
  });

  it('applies the sdk-cli rules by time and by temp dir only', () => {
    expect(
      classifyAutomated({ ...base, agent: 'claude', signals: sdk('2026-12-10T00:00:00Z') }, ctx()),
    ).toBe(true);
    // Older Helm chats also use sdk-cli and must stay visible.
    expect(
      classifyAutomated({ ...base, agent: 'claude', signals: sdk('2026-11-10T00:00:00Z') }, ctx()),
    ).toBe(false);
    expect(
      classifyAutomated(
        { id: 'x', cwd: '/tmp/cap', agent: 'claude', signals: sdk('2026-11-10T00:00:00Z') },
        ctx(),
      ),
    ).toBe(true);
    expect(
      classifyAutomated({ id: 'x', cwd: '/tmpfoo', agent: 'claude', signals: sdk('2026-11-10T00:00:00Z') }, ctx()),
    ).toBe(false);
    expect(
      classifyAutomated(
        { ...base, agent: 'claude', signals: sdk('2026-12-10T00:00:00Z') },
        ctx({ since: null }),
      ),
    ).toBe(false);
    // A chat Helm started after `since` is not automated even while idle.
    expect(
      classifyAutomated(
        { ...base, agent: 'claude', signals: sdk('2026-12-10T00:00:00Z') },
        ctx({ registered: new Set(['x']) }),
      ),
    ).toBe(false);
    expect(
      classifyAutomated(
        { ...base, agent: 'claude', signals: { reviewerPrompt: false, entrypoint: 'cli', firstTimestamp: '2026-12-10T00:00:00Z' } },
        ctx(),
      ),
    ).toBe(false);
  });

  it('never flags opencode', () => {
    expect(
      classifyAutomated({ ...base, agent: 'opencode', signals: sdk('2026-12-10T00:00:00Z') }, ctx({ agyParents: new Set(['x']) })),
    ).toBe(false);
  });
});

describe('HelmChatRegistry', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-helm-'));
    file = path.join(dir, 'nested', 'helm-chats.json');
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('creates the file with a stable since and records ids', async () => {
    const reg = new HelmChatRegistry(file);
    const first = await reg.snapshot();
    await Promise.all([reg.add('a'), reg.add('b'), reg.add('a')]);
    const again = await new HelmChatRegistry(file).snapshot();
    expect(again.since).toBe(first.since);
    expect([...again.ids].sort()).toEqual(['a', 'b']);
  });

  it('adds before any snapshot and survives a corrupt file', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{oops');
    const reg = new HelmChatRegistry(file);
    expect((await reg.snapshot()).ids.size).toBe(0);
    await reg.add('a');
    expect([...(await reg.snapshot()).ids]).toEqual(['a']);
  });

  it('never overwrites the registry after an unreadable (non-ENOENT) read', async () => {
    // A directory at the file path makes readFile fail with EISDIR.
    await fs.mkdir(file, { recursive: true });
    const reg = new HelmChatRegistry(file);
    await expect(reg.add('a')).rejects.toThrow();
    const snap = await reg.snapshot();
    expect(snap.ids.size).toBe(0);
    expect((await fs.stat(file)).isDirectory()).toBe(true);
  });

  it('refreshes the recency of an existing id and skips the write when already newest', async () => {
    const reg = new HelmChatRegistry(file);
    await reg.add('a');
    await reg.add('b');
    await reg.add('a');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).ids).toEqual(['b', 'a']);
    const before = (await fs.stat(file)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await reg.add('a');
    expect((await fs.stat(file)).mtimeMs).toBe(before);
  });

  it('degrades to an in-memory since when the path is unwritable', async () => {
    const reg = new HelmChatRegistry(path.join(file, 'x', 'y.json'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'a file, not a dir');
    const snap = await reg.snapshot();
    expect(typeof snap.since).toBe('number');
  });
});

describe('SessionManager registers Helm chats', () => {
  class Proc implements AgentProcess {
    private cbs = new Set<(ev: StreamEventPayload) => void>();
    emit(ev: StreamEventPayload) {
      for (const cb of this.cbs) cb(ev);
    }
    sendUserMessage(): void {}
    cancel(): void {}
    kill(): void {}
    onEvent(cb: (ev: StreamEventPayload) => void): void {
      this.cbs.add(cb);
    }
    onExit(): void {}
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

  it('does not register a resumed chat on open, only once a message is sent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-helm-sm-'));
    try {
      const reg = new HelmChatRegistry(path.join(dir, 'helm.json'));
      const adapter = new Adapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter } as never,
        { helmChats: reg },
      );
      const s = await sm.createSession({ agent: 'claude', cwd: dir, conversationId: 'resumed' });
      await new Promise((r) => setTimeout(r, 30));
      expect((await reg.snapshot()).ids.size).toBe(0);
      // Idle (viewed) sessions are not "active" for classification.
      expect(sm.getActiveConversationIds().has('resumed')).toBe(false);
      sm.sendMessage(s.sessionId, 'hi');
      await new Promise((r) => setTimeout(r, 30));
      expect([...(await reg.snapshot()).ids]).toEqual(['resumed']);
      expect(sm.getActiveConversationIds().has('resumed')).toBe(true);
      sm.shutdownAll();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('registers learned and forked ids', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-helm-sm-'));
    try {
      const reg = new HelmChatRegistry(path.join(dir, 'helm.json'));
      const adapter = new Adapter();
      const sm = new SessionManager(
        { claude: adapter, agy: adapter, opencode: adapter, codex: adapter } as never,
        { helmChats: reg },
      );
      const s2 = await sm.createSession({ agent: 'claude', cwd: dir });
      sm.sendMessage(s2.sessionId, 'hi');
      adapter.last!.emit({ type: 'session_started', conversationId: 'learned' } as StreamEventPayload);
      adapter.last!.emit({ type: 'turn_complete', conversationId: 'forked' } as StreamEventPayload);
      await new Promise((r) => setTimeout(r, 50));
      expect([...(await reg.snapshot()).ids].sort()).toEqual(['forked', 'learned']);
      sm.shutdownAll();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('readAgyParentIds', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-agydb-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  function makeDb(file: string, rows: Array<[string, string, number]>) {
    const db = new DatabaseSync(file);
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0)',
    );
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
    for (const r of rows) ins.run(...r);
    db.close();
  }

  it('returns conversations with a parent and refreshes when the db changes', async () => {
    const file = path.join(dir, 'c.db');
    makeDb(file, [
      ['root', '', 0],
      ['child', 'root', 1],
      ['deep', '', 2],
    ]);
    expect([...readAgyParentIds(file)].sort()).toEqual(['child', 'deep']);
    const db = new DatabaseSync(file);
    db.exec("INSERT INTO conversation_summaries VALUES ('later', 'root', 1)");
    db.close();
    expect(readAgyParentIds(file).has('later')).toBe(true);
  });

  it('degrades to an empty set for missing, corrupt or incompatible databases', async () => {
    expect(readAgyParentIds(path.join(dir, 'missing.db')).size).toBe(0);
    const junk = path.join(dir, 'junk.db');
    await fs.writeFile(junk, 'not sqlite at all');
    expect(readAgyParentIds(junk).size).toBe(0);
    const other = path.join(dir, 'other.db');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE other (x)');
    db.close();
    expect(readAgyParentIds(other).size).toBe(0);
  });
});

describe('listAllConversations automation flag', () => {
  let tmp: string;
  let brainDir: string;
  let claudeDir: string;

  async function agy(id: string, prompt: string) {
    const logs = path.join(brainDir, id, '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(
      path.join(logs, 'transcript.jsonl'),
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-14T09:00:00Z',
        cwd: '/home/u/p',
        content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
      }) + '\n',
    );
  }
  async function claude(id: string, prompt: string, cwd: string, entrypoint: string, ts: string) {
    const dir = path.join(claudeDir, 'proj');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${id}.jsonl`),
      JSON.stringify({
        type: 'user',
        cwd,
        entrypoint,
        timestamp: ts,
        message: { role: 'user', content: prompt },
      }) + '\n',
    );
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-auto-'));
    brainDir = path.join(tmp, 'brain');
    claudeDir = path.join(tmp, 'claude');
    await agy('agy-user', 'Fix the bug');
    await agy('agy-sub', 'Do a subtask');
    await agy('agy-rev', '/plan You are an independent reviewer of the diff');
    await claude('c-old', 'Hello', '/home/u/p', 'sdk-cli', '2026-11-01T00:00:00Z');
    await claude('c-new', 'Reply OK only.', '/home/u/p', 'sdk-cli', '2026-12-10T00:00:00Z');
    await claude('c-new-helm', 'Hi there', '/home/u/p', 'sdk-cli', '2026-12-10T00:00:00Z');
    await claude('c-tmp', 'Reply OK only.', '/tmp/cap', 'sdk-cli', '2026-11-01T00:00:00Z');
    await claude('c-cli', 'Hello from terminal', '/home/u/p', 'cli', '2026-12-10T00:00:00Z');
    // OpenCode's claude-agent provider mirrors its sessions here; they are listed as OpenCode chats.
    await claude('c-opencode', 'risolvi issue 115', '/home/u/p', 'opencode', '2026-12-10T00:00:00Z');
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  it('flags automated chats and recomputes registry-dependent results on every call', async () => {
    const run = async (over: Partial<AutomationContext>) =>
      new Map(
        (
          await listAllConversations({
            brainDir,
            claudeProjectsDir: claudeDir,
            opencodeDbPath: path.join(tmp, 'none.db'),
            automation: ctx({ agyParents: new Set(['agy-sub']), ...over }),
          })
        ).map((c) => [c.id, c.automated === true]),
      );
    const first = await run({});
    expect(Object.fromEntries(first)).toEqual({
      'agy-user': false,
      'agy-sub': true,
      'agy-rev': true,
      'c-old': false,
      'c-new': true,
      'c-new-helm': true,
      'c-tmp': true,
      'c-cli': false,
    });
    // Same cached transcripts, different registry: the decision must follow it.
    const second = await run({ registered: new Set(['c-new-helm']) });
    expect(second.get('c-new-helm')).toBe(false);
    expect(second.get('c-new')).toBe(true);
    const live = await run({ registered: new Set(['agy-rev']), live: new Set(['agy-rev']) });
    expect(live.get('agy-rev')).toBe(false);
  });

  it('omits the flag when no automation context is given', async () => {
    const list = await listAllConversations({ brainDir, claudeProjectsDir: claudeDir, opencodeDbPath: path.join(tmp, 'none.db') });
    expect(list.some((c) => 'automated' in c)).toBe(false);
  });
});
