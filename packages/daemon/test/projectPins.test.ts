import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectPinStore } from '../src/projectPins.js';

describe('ProjectPinStore', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-pins-'));
    file = path.join(dir, 'nested', 'pins.json');
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('persists pins across instances and keeps concurrent updates', async () => {
    const store = new ProjectPinStore(file);
    expect((await store.list()).size).toBe(0);
    await Promise.all([store.set('/p/a', true), store.set('/p/b', true), store.set('/p/a', true)]);
    expect([...(await new ProjectPinStore(file).list())]).toEqual(['/p/a', '/p/b']);
    await store.set('/p/a', false);
    expect([...(await store.list())]).toEqual(['/p/b']);
  });

  it('ignores a corrupt file', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const raw of ['{oops', 'null', '{"pinned":"x"}']) {
      await fs.writeFile(file, raw);
      expect((await new ProjectPinStore(file).list()).size).toBe(0);
    }
  });
});
