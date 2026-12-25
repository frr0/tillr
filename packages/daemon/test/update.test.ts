import { describe, it, expect, vi } from 'vitest';
import { parseArgs, runCli } from '../src/cli.js';
import {
  checkForUpdate,
  compareVersions,
  isNpmInstall,
  manualUpdateHint,
  NPM_COMMAND,
  resolveUpdaterPath,
  runUpdate,
  type Fetcher,
  type UpdateDeps,
} from '../src/update.js';

const release = (tag: string, extra: object = {}): Fetcher => async () => ({
  ok: true,
  status: 200,
  json: async () => ({ tag_name: tag, ...extra }),
});

describe('compareVersions', () => {
  it('orders versions and prereleases', () => {
    expect(compareVersions('0.1.0', '0.2.0')).toBe(-1);
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.2.0-beta.1', '0.2.0')).toBe(-1);
    expect(compareVersions('0.2.0', '0.2.0-beta.3')).toBe(1);
    expect(compareVersions('0.2.0-beta.2', '0.2.0-beta.10')).toBe(-1);
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1);
    expect(compareVersions('dev', '1.0.0')).toBeNull();
  });
});

describe('checkForUpdate', () => {
  it('reports availability', async () => {
    expect(await checkForUpdate('0.1.0', release('v0.2.0'))).toEqual({ current: '0.1.0', latest: '0.2.0', updateAvailable: true });
    expect((await checkForUpdate('0.2.0', release('v0.2.0'))).updateAvailable).toBe(false);
    expect((await checkForUpdate('0.3.0-beta.1', release('v0.2.0'))).updateAvailable).toBe(false);
    expect((await checkForUpdate('0.2.0-beta.1', release('v0.2.0'))).updateAvailable).toBe(true);
  });
  it('rejects bad responses', async () => {
    await expect(checkForUpdate('0.1.0', async () => ({ ok: false, status: 403, json: async () => ({}) }))).rejects.toThrow('403');
    await expect(checkForUpdate('0.1.0', release('v0.2.0', { prerelease: true }))).rejects.toThrow();
    await expect(checkForUpdate('0.1.0', release('nope'))).rejects.toThrow();
    await expect(checkForUpdate('0.1.0', async () => ({ ok: true, status: 200, json: async () => null }))).rejects.toThrow('Unexpected');
    expect((await checkForUpdate('0.1.0', release(' v0.2.0\n'))).latest).toBe('0.2.0');
  });
});

describe('resolveUpdaterPath / isNpmInstall', () => {
  const probe = (set: string[]) => ({ isExecutable: (p: string) => set.includes(p) });
  it('prefers sibling, then ~/.local/bin, then PATH', () => {
    const all = ['/opt/x/tillr-update', '/home/u/.local/bin/tillr-update', '/usr/bin/tillr-update'];
    const r = (set: string[], pathEnv = '/usr/bin') => resolveUpdaterPath('/opt/x/tillr-daemon', '/home/u', pathEnv, probe(set), 'linux');
    expect(r(all)).toBe('/opt/x/tillr-update');
    expect(r(all.slice(1))).toBe('/home/u/.local/bin/tillr-update');
    expect(r(all.slice(2), '/bin:/usr/bin')).toBe('/usr/bin/tillr-update');
    expect(r([])).toBeNull();
  });
  it('looks for tillr-update.exe on Windows (the dist PowerShell installer ships an .exe)', () => {
    const seen: string[] = [];
    const rec = { isExecutable: (p: string) => (seen.push(p), false) };
    expect(resolveUpdaterPath('C:\\x\\tillr-daemon.exe', 'C:\\Users\\u', 'C:\\bin;D:\\tools', rec, 'win32')).toBeNull();
    expect(seen).toEqual([
      'C:\\x\\tillr-update.exe',
      'C:\\Users\\u\\.local\\bin\\tillr-update.exe',
      'C:\\bin\\tillr-update.exe',
      'D:\\tools\\tillr-update.exe',
    ]);
  });
  it('shows the platform-specific installer in the manual update hint', () => {
    expect(manualUpdateHint('/opt/x/tillr-daemon', 'linux')).toContain('tillr-installer.sh');
    expect(manualUpdateHint('C:\\x\\tillr-daemon.exe', 'win32')).toContain('tillr-installer.ps1');
    expect(manualUpdateHint('/usr/lib/node_modules/tillr/bin', 'win32')).toContain(NPM_COMMAND);
  });
  it('detects npm installs', () => {
    expect(isNpmInstall('/usr/lib/node_modules/tillr/node_modules/.bin/tillr-daemon')).toBe(true);
    expect(isNpmInstall('/home/u/.local/bin/tillr-daemon')).toBe(false);
  });
});

describe('runUpdate', () => {
  const mk = (over: Partial<UpdateDeps> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const scheduleRestart = vi.fn(async () => {});
    const deps: UpdateDeps = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      version: '0.1.0',
      fetcher: release('v0.2.0'),
      execPath: '/opt/x/tillr-daemon',
      home: '/home/u',
      pathEnv: '',
      platform: 'linux',
      probe: { isExecutable: (p) => p === '/opt/x/tillr-update' },
      spawnUpdater: async () => 0,
      serviceManager: () => ({ unitPath: () => '/u', scheduleRestart }) as never,
      serviceInstalled: () => true,
      ...over,
    };
    return { out, err, deps, scheduleRestart };
  };

  it('--check exit codes', async () => {
    expect(await runUpdate({ check: true }, mk().deps)).toBe(10);
    expect(await runUpdate({ check: true }, mk({ version: '0.2.0' }).deps)).toBe(0);
    const failing = mk({ fetcher: async () => { throw new Error('offline'); } });
    expect(await runUpdate({ check: true }, failing.deps)).toBe(1);
    expect(failing.err[0]).toContain('offline');
  });
  it('prints hints when updater is missing', async () => {
    const shell = mk({ probe: { isExecutable: () => false } });
    expect(await runUpdate({ check: false }, shell.deps)).toBe(1);
    expect(shell.err[0]).toContain('tillr-installer.sh');
    const winShell = mk({ platform: 'win32', execPath: 'C:\\x\\tillr-daemon.exe', probe: { isExecutable: () => false } });
    expect(await runUpdate({ check: false }, winShell.deps)).toBe(1);
    expect(winShell.err[0]).toContain('tillr-installer.ps1');
    const npm = mk({ probe: { isExecutable: () => false }, execPath: '/usr/lib/node_modules/tillr/bin/tillr-daemon' });
    expect(await runUpdate({ check: false }, npm.deps)).toBe(1);
    expect(npm.err[0]).toContain('npm i -g tillr');
  });
  it('npm installs always get the npm hint, even with a stale updater', async () => {
    const t = mk({ execPath: '/usr/lib/node_modules/tillr/bin/tillr-daemon', probe: { isExecutable: () => true } });
    const spawnUpdater = vi.fn(async () => 0);
    expect(await runUpdate({ check: false }, { ...t.deps, spawnUpdater })).toBe(1);
    expect(spawnUpdater).not.toHaveBeenCalled();
    expect(t.err[0]).toContain('npm i -g tillr');
  });
  it('handles a throwing updater spawn and a throwing restart', async () => {
    const s = mk({ spawnUpdater: async () => { throw new Error('boom'); } });
    expect(await runUpdate({ check: false }, s.deps)).toBe(1);
    expect(s.err[0]).toContain('boom');
    const t = mk();
    t.scheduleRestart.mockRejectedValueOnce(new Error('systemd gone'));
    expect(await runUpdate({ check: false }, t.deps)).toBe(0);
    expect(t.out.join('\n')).toContain('after it is restarted');
  });
  it('restarts the service after a successful update', async () => {
    const t = mk();
    expect(await runUpdate({ check: false }, t.deps)).toBe(0);
    expect(t.scheduleRestart).toHaveBeenCalledWith(3);
  });
  it('looks up tillr-update.exe on win32 and restarts the service', async () => {
    const spawnUpdater = vi.fn(async () => 0);
    const t = mk({
      platform: 'win32',
      execPath: 'C:\\x\\tillr-daemon.exe',
      home: 'C:\\Users\\u',
      probe: { isExecutable: (p) => p === 'C:\\x\\tillr-update.exe' },
      spawnUpdater,
    });
    expect(await runUpdate({ check: false }, t.deps)).toBe(0);
    expect(spawnUpdater).toHaveBeenCalledWith('C:\\x\\tillr-update.exe');
    expect(t.scheduleRestart).toHaveBeenCalledWith(3);
  });
  it('skips restart without service and propagates updater failure', async () => {
    const t = mk({ serviceInstalled: () => false });
    expect(await runUpdate({ check: false }, t.deps)).toBe(0);
    expect(t.scheduleRestart).not.toHaveBeenCalled();
    expect(t.out.join('\n')).toContain('after it is restarted');
    const f = mk({ spawnUpdater: async () => 7 });
    expect(await runUpdate({ check: false }, f.deps)).toBe(7);
    expect(f.scheduleRestart).not.toHaveBeenCalled();
  });
});

describe('cli wiring', () => {
  it('parses update', () => {
    expect(parseArgs(['update'])).toEqual({ kind: 'update', check: false });
    expect(parseArgs(['update', '--check'])).toEqual({ kind: 'update', check: true });
    expect(parseArgs(['update', 'x']).kind).toBe('error');
  });
  it('dispatches to deps.update', async () => {
    const update = vi.fn(async () => 10);
    expect(await runCli(['update', '--check'], { update, out: () => {}, err: () => {} })).toBe(10);
    expect(update).toHaveBeenCalledWith({ check: true });
  });
});
