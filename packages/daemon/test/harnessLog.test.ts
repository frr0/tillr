import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentType } from '@tillr/shared';
import { HarnessEventLog } from '../src/harnessLog.js';

describe('HarnessEventLog', () => {
  let dir: string;
  let log: HarnessEventLog;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-hlog-'));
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

  // POSIX-only by nature: asserts 0600/0700 mode bits
  it.skipIf(process.platform === 'win32')('writes files 0600 in 0700 directories', async () => {
    log.append('claude', 'c1', 's', text('a'));
    await log.flush();
    const file = path.join(dir, 'claude', 'c1.jsonl');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  describe('fork head pointers', () => {
    it('returns the id unchanged without a pointer', async () => {
      expect(await log.resolveHead('native', 'c1')).toBe('c1');
      expect(await log.resolveHeadInfo('native', 'c1')).toEqual({ headId: 'c1' });
    });

    // POSIX-only by nature: asserts 0600/0700 mode bits
    it.skipIf(process.platform === 'win32')('follows multiple hops, keeps the pinned chain id and writes 0600 files', async () => {
      await log.setHead('native', 'c1', 'f1', 'chain-1');
      await log.setHead('native', 'f1', 'f2');
      expect(await log.resolveHeadInfo('native', 'c1')).toEqual({ headId: 'f2', chainId: 'chain-1' });
      const mode = (await fs.stat(path.join(dir, 'native', 'c1.head'))).mode & 0o777;
      expect(mode).toBe(0o600);
      expect((await fs.readdir(path.join(dir, 'native'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('overwrites an earlier pointer', async () => {
      await log.setHead('native', 'c1', 'f1');
      await log.setHead('native', 'c1', 'f2');
      expect(await log.resolveHead('native', 'c1')).toBe('f2');
    });

    it('terminates on a pointer cycle', async () => {
      await log.setHead('native', 'a', 'b');
      await log.setHead('native', 'b', 'a');
      const head = await log.resolveHead('native', 'a');
      expect(['a', 'b']).toContain(head);
    });

    it('rejects invalid ids', async () => {
      await expect(log.setHead('native', 'c1', '../x')).rejects.toThrow('Invalid conversation id');
      await expect(log.setHead('native', 'c1', 'f1', '../x')).rejects.toThrow('Invalid chain id');
      await expect(log.setHead('native', '../c1', 'f1')).rejects.toThrow('Invalid conversation id');
      await expect(log.setHead('bogus' as AgentType, 'c1', 'f1')).rejects.toThrow('Invalid agent');
    });

    it('ignores corrupt or unsafe pointer contents', async () => {
      await fs.mkdir(path.join(dir, 'native'), { recursive: true });
      await fs.writeFile(path.join(dir, 'native', 'bad1.head'), '{not json');
      await fs.writeFile(path.join(dir, 'native', 'bad2.head'), '../escape\n');
      await fs.writeFile(path.join(dir, 'native', 'bad3.head'), '');
      await fs.writeFile(path.join(dir, 'native', 'bad4.head'), '{"head":42}');
      for (const id of ['bad1', 'bad2', 'bad3', 'bad4']) {
        expect(await log.resolveHead('native', id)).toBe(id);
      }
    });

    it('accepts a plain-text pointer', async () => {
      await fs.mkdir(path.join(dir, 'native'), { recursive: true });
      await fs.writeFile(path.join(dir, 'native', 'plain.head'), 'target\n');
      expect(await log.resolveHead('native', 'plain')).toBe('target');
    });

    it('cleans up the temp file when the rename fails', async () => {
      await fs.mkdir(path.join(dir, 'native', 'c1.head'), { recursive: true });
      await expect(log.setHead('native', 'c1', 'f1')).rejects.toThrow();
      expect((await fs.readdir(path.join(dir, 'native'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });
  });
});

describe('HarnessEventLog image blobs', () => {
  let dir: string;
  let log: HarnessEventLog;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-hblob-'));
    log = new HarnessEventLog(dir);
  });
  afterEach(async () => {
    await log.flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const img = { name: 'a.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=' };
  const msg = (text: string) => ({ type: 'user_message' as const, text, images: [img] });

  it('stores a repeated image once and keeps base64 out of the log file', async () => {
    log.append('native', 'c1', 's1', msg('one'));
    log.append('native', 'c1', 's1', msg('two'));
    await log.flush();
    expect(await fs.readdir(path.join(dir, 'blobs'))).toHaveLength(1);
    const raw = await fs.readFile(path.join(dir, 'native', 'c1.jsonl'), 'utf8').catch(async () => {
      const found: string[] = [];
      const walk = async (d: string) => {
        for (const e of await fs.readdir(d, { withFileTypes: true })) {
          if (e.isDirectory()) await walk(path.join(d, e.name));
          else if (e.name.endsWith('.jsonl')) found.push(await fs.readFile(path.join(d, e.name), 'utf8'));
        }
      };
      await walk(dir);
      return found.join('\n');
    });
    expect(raw).not.toContain('aGVsbG8=');
    const events = await log.read('native', 'c1');
    expect((events[1].event as any).images).toEqual([img]);
    const meta = await log.read('native', 'c1', { hydrateImages: false });
    expect((meta[0].event as any).images[0].dataBase64).toBeUndefined();
  });

  it('forks reference the same blobs and still hydrate', async () => {
    log.append('native', 'c1', 's1', msg('one'));
    await log.flush();
    await log.fork('native', 'c1', 1, 'c2');
    expect(await fs.readdir(path.join(dir, 'blobs'))).toHaveLength(1);
    expect(((await log.read('native', 'c2'))[0].event as any).images).toEqual([img]);
    const raw = await log.read('native', 'c2', { hydrateImages: false });
    const stored = (raw[0].event as any).images[0];
    expect(stored.blobHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.dataBase64).toBeUndefined();
    expect(JSON.stringify(raw)).not.toContain('aGVsbG8=');
  });

  // POSIX-only by nature: asserts 0600/0700 mode bits
  it.skipIf(process.platform === 'win32')('writes blobs 0600 in a 0700 directory', async () => {
    log.append('native', 'c1', 's1', msg('one'));
    await log.flush();
    const [name] = await fs.readdir(path.join(dir, 'blobs'));
    expect((await fs.stat(path.join(dir, 'blobs', name))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(dir, 'blobs'))).mode & 0o777).toBe(0o700);
  });

  it('warns and returns empty data for missing blobs, and mixes legacy inline with blob events', async () => {
    log.append('native', 'c1', 's1', { type: 'user_message', text: 'new', images: [img] });
    await log.flush();
    const file = (log as any).filePath('native', 'c1');
    const legacyRec = { v: 1, id: 'y', seq: 2, ts: 0, agent: 'native', conversationId: 'c1', sessionId: 's1', event: msg('old') };
    await fs.appendFile(file, JSON.stringify(legacyRec) + '\n');
    const mixed = await new HarnessEventLog(dir).read('native', 'c1');
    expect(mixed.map((e) => (e.event as any).images[0].dataBase64)).toEqual(['aGVsbG8=', 'aGVsbG8=']);

    await fs.rm(path.join(dir, 'blobs'), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const after = await new HarnessEventLog(dir).read('native', 'c1');
      expect((after[0].event as any).images[0]).toEqual({ name: 'a.png', mimeType: 'image/png', dataBase64: '' });
      expect((after[1].event as any).images[0].dataBase64).toBe('aGVsbG8=');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('native/c1');
    } finally {
      warn.mockRestore();
    }
  });

  it('reads legacy logs with inline base64', async () => {
    const legacy = new HarnessEventLog(dir);
    const file = (legacy as any).filePath('native', 'old');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const rec = { v: 1, id: 'x', seq: 1, ts: 0, agent: 'native', conversationId: 'old', sessionId: 's', event: msg('hi') };
    await fs.writeFile(file, JSON.stringify(rec) + '\n');
    expect(((await legacy.read('native', 'old'))[0].event as any).images).toEqual([img]);
  });
});
