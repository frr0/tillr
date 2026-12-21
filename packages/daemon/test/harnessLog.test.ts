import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentType } from '@shellgui/shared';
import { HarnessEventLog } from '../src/harnessLog.js';

describe('HarnessEventLog', () => {
  let dir: string;
  let log: HarnessEventLog;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-hlog-'));
    log = new HarnessEventLog(dir);
  });
  afterEach(async () => {
    await log.flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const text = (t: string) => ({ type: 'text_delta' as const, text: t });

  it('appends with monotonic seq across a new instance on the same dir', async () => {
    log.append('claude', 'c1', 's1', text('a'));
    log.append('claude', 'c1', 's1', text('b'));
    await log.flush();
    const again = new HarnessEventLog(dir);
    again.append('claude', 'c1', 's2', text('c'));
    await again.flush();
    const events = await again.read('claude', 'c1');
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events.map((e) => (e.event as { text: string }).text)).toEqual(['a', 'b', 'c']);
    expect(events[2]).toMatchObject({ v: 1, agent: 'claude', conversationId: 'c1', sessionId: 's2' });
    expect(new Set(events.map((e) => e.id)).size).toBe(3);
  });

  it('persists the originating session sequence separately from the conversation sequence', async () => {
    log.append('claude', 'c1', 's1', { type: 'user_message', text: 'hello' }, Date.now(), 42);
    await log.flush();
    const [record] = await log.read('claude', 'c1');
    expect(record.seq).toBe(1);
    expect(record.sessionSeq).toBe(42);
  });

  it('supports sinceSeq and limit, and returns [] for a missing file', async () => {
    for (const t of ['a', 'b', 'c', 'd']) log.append('codex', 'c1', 's', text(t));
    await log.flush();
    expect((await log.read('codex', 'c1', { sinceSeq: 1, limit: 2 })).map((e) => e.seq)).toEqual([2, 3]);
    expect(await log.read('codex', 'nope')).toEqual([]);
  });

  it('skips a corrupt trailing line and continues the seq', async () => {
    log.append('claude', 'c1', 's', text('a'));
    await log.flush();
    const file = path.join(dir, 'claude', 'c1.jsonl');
    await fs.appendFile(file, '{"v":1,"seq":2,"ev');
    const fresh = new HarnessEventLog(dir);
    expect((await fresh.read('claude', 'c1')).map((e) => e.seq)).toEqual([1]);
    fresh.append('claude', 'c1', 's', text('b'));
    await fresh.flush();
    expect((await fresh.read('claude', 'c1')).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('rejects path traversal and unknown agents without throwing on append', async () => {
    for (const id of ['..', '.', '', '../x', 'a/b', '-rf']) {
      log.append('claude', id, 's', text('x'));
      await expect(log.read('claude', id)).rejects.toThrow();
    }
    log.append('nope' as AgentType, 'c1', 's', text('x'));
    await log.flush();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('forks up to a seq, rewriting the conversation id, and refuses an existing target', async () => {
    for (const t of ['a', 'b', 'c']) log.append('claude', 'src', 's', text(t));
    await log.flush();
    await log.fork('claude', 'src', 2, 'dst');
    const events = await log.read('claude', 'dst');
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(events.every((e) => e.conversationId === 'dst')).toBe(true);
    await expect(log.fork('claude', 'src', 2, 'dst')).rejects.toThrow();
    log.append('claude', 'dst', 's', text('d'));
    await log.flush();
    expect((await log.read('claude', 'dst')).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('writes files 0600 in 0700 directories', async () => {
    log.append('claude', 'c1', 's', text('a'));
    await log.flush();
    const file = path.join(dir, 'claude', 'c1.jsonl');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });
});
