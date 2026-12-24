import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRunner } from '../src/platform/runner.js';
import { createWin32ServiceManager } from '../src/platform/win32.js';

// Real Task Scheduler round trip: only on the Windows CI runner.
const enabled = process.platform === 'win32' && !!process.env.CI;

describe.skipIf(!enabled)('win32 service (real Task Scheduler)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-win-int-'));
  const sm = createWin32ServiceManager({ dir });
  const xml = path.join(dir, 'tillr-daemon.xml');
  const cmd = path.join(dir, 'tillr-daemon.cmd');
  const log = path.join(dir, 'tillr-daemon.log');

  afterAll(async () => {
    await defaultRunner('schtasks', ['/End', '/TN', 'tillr-daemon']);
    await defaultRunner('schtasks', ['/Delete', '/TN', 'tillr-daemon', '/F']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('installs, runs through conhost and the launcher, and uninstalls', async () => {
    await sm.install({ execStart: [process.execPath, '-e', 'setTimeout(()=>{}, 60000)'], pathEnv: process.env.PATH ?? '', start: false });
    expect(await sm.queryState()).toEqual({ active: false, enabled: true });
    expect((await defaultRunner('schtasks', ['/Query', '/TN', 'tillr-daemon', '/XML'])).code).toBe(0);

    const r = await defaultRunner('schtasks', ['/Run', '/TN', 'tillr-daemon']);
    expect(r.code).toBe(0);
    let active = false;
    for (let i = 0; i < 30 && !active; i++) {
      active = (await sm.queryState()).active;
      if (!active) await new Promise((res) => setTimeout(res, 500));
    }
    expect(active).toBe(true);
    expect(fs.existsSync(log)).toBe(true);

    await sm.uninstall();
    expect(await sm.queryState()).toEqual({ active: false, enabled: false });
    expect(fs.existsSync(xml)).toBe(false);
    expect(fs.existsSync(cmd)).toBe(false);
  }, 60_000);
});
