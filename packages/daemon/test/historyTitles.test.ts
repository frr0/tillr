import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listAgyConversations, listClaudeConversations } from '../src/history/index.js';
import { listCodexConversations } from '../src/history/codexHistory.js';
import { listOpencodeConversations } from '../src/history/opencodeHistory.js';

const NOTE = [
  '# Fix `truncateTitle`',
  '',
  '**Goal**: show plain titles in the [chat list](https://example.com).',
  '',
  '---',
  'Continue from here. (Handoff from a previous tillr session; full note saved at /v/note.md.)',
].join('\n');

const EXPECTED = 'Fix truncateTitle Goal: show plain titles in the chat list. Continue from her...';

describe('conversation titles from a Markdown first message', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-titles-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, ...entries: unknown[]) {
    const full = path.join(dir, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }

  it('are plain text for claude', async () => {
    await write('proj/conv.jsonl', {
      type: 'user',
      cwd: '/repo',
      timestamp: '2027-01-01T10:00:00Z',
      message: { role: 'user', content: NOTE },
    });
    const [conv] = await listClaudeConversations(dir);
    expect(conv.title).toBe(EXPECTED);
  });

  it('are plain text for agy', async () => {
    await write('conv/.system_generated/logs/transcript.jsonl', {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2027-01-01T10:00:00Z',
      content: `<USER_REQUEST>\n${NOTE}\n</USER_REQUEST>`,
    });
    const [conv] = await listAgyConversations(dir);
    expect(conv.title).toBe(EXPECTED);
  });

  it('are plain text for codex', async () => {
    await write('rollout.jsonl', {
      type: 'event_msg',
      timestamp: '2027-01-01T10:00:00Z',
      payload: { type: 'user_message', message: NOTE },
    });
    const [conv] = await listCodexConversations(dir);
    expect(conv.title).toBe(EXPECTED);
  });

  it('are plain text for opencode', async () => {
    const dbPath = path.join(dir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_updated INTEGER NOT NULL, time_archived INTEGER)',
    );
    db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?)').run('ses', null, '/repo', NOTE, 1000, null);
    db.close();
    const [conv] = await listOpencodeConversations(dbPath);
    expect(conv.title).toBe(EXPECTED);
  });
});
