import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { parseArgs, resolveExecStart, runCli } from '../src/cli.js';
import { DAEMON_VERSION } from '../src/version.js';

describe('parseArgs', () => {
  it('defaults to serve', () => {
    expect(parseArgs([])).toEqual({ kind: 'serve', localOnly: false, showPairing: false });
    expect(parseArgs(['--show-pairing'])).toEqual({ kind: 'serve', localOnly: false, showPairing: true });
    expect(parseArgs(['serve', '--local-only'])).toEqual({ kind: 'serve', localOnly: true, showPairing: false });
  });
  it('parses subcommands', () => {
    expect(parseArgs(['service', 'install'])).toEqual({ kind: 'service', action: 'install' });
    expect(parseArgs(['service', 'status'])).toEqual({ kind: 'service', action: 'status' });
    expect(parseArgs(['pair'])).toEqual({ kind: 'pair' });
    expect(parseArgs(['agy-hook'])).toEqual({ kind: 'agy-hook' });
    expect(parseArgs(['version'])).toEqual({ kind: 'version' });
    expect(parseArgs(['--help'])).toEqual({ kind: 'help' });
  });
  it('rejects unknown input', () => {
    expect(parseArgs(['bogus']).kind).toBe('error');
    expect(parseArgs(['serve', '--nope']).kind).toBe('error');
    expect(parseArgs(['service']).kind).toBe('error');
    expect(parseArgs(['service', 'restart']).kind).toBe('error');
    expect(parseArgs(['agy-hook', 'extra']).kind).toBe('error');
  });
});

describe('runCli', () => {
  const mk = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
  };
  it('prints version', async () => {
    const t = mk();
    expect(await runCli(['version'], t.deps)).toBe(0);
    expect(t.out).toEqual([`tillr-daemon ${DAEMON_VERSION}`]);
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(DAEMON_VERSION).toBe(pkg.version);
  });
  it('exits 2 with usage on unknown command', async () => {
    const t = mk();
    expect(await runCli(['bogus'], t.deps)).toBe(2);
    expect(t.err.join('\n')).toContain('Unknown command: bogus');
    expect(t.err.join('\n')).toContain('Usage:');
  });
  it('dispatches serve with flags and returns null', async () => {
    const t = mk();
    const serve = vi.fn(async () => {});
    expect(await runCli(['--local-only'], { ...t.deps, serve })).toBeNull();
    expect(serve).toHaveBeenCalledWith({ localOnly: true, showPairing: false });
  });
  it('pairs through the configured remote address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-pair-'));
    vi.stubEnv('HOME', dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fs.mkdirSync(path.join(dir, '.config', 'tillr'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.config', 'tillr', 'config.json'),
        JSON.stringify({ host: '127.0.0.1', port: 7890, authToken: 'tok', projectsRoot: dir, remoteAddress: 'https://pc.example.com' }),
      );
      expect(await runCli(['pair'])).toBe(0);
      expect(log).toHaveBeenCalledWith('Pairing URI: tillrs://pc.example.com?token=tok');
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('does not print a loopback pairing URI for the tunnel', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-pair-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(dir, '.config'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fs.mkdirSync(path.join(dir, '.config', 'tillr'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.config', 'tillr', 'config.json'),
        JSON.stringify({ host: '127.0.0.1', port: 7890, authToken: 'tok', projectsRoot: dir, remoteTunnel: 'cloudflare' }),
      );
      expect(await runCli(['pair'])).toBe(0);
      expect(log).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Cloudflare tunnel selected'));
    } finally {
      log.mockRestore();
      error.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('dispatches agy-hook', async () => {
    const t = mk();
    const agyHook = vi.fn(async () => {});
    expect(await runCli(['agy-hook'], { ...t.deps, agyHook })).toBe(0);
    expect(agyHook).toHaveBeenCalledTimes(1);
  });
  it('removes agy hooks on service uninstall', async () => {
    const t = mk();
    const removeAgyHooks = vi.fn(() => true);
    const serviceManager = () => ({
      install: async () => [],
      uninstall: async () => ['removed'],
      status: async () => [],
    });
    const stopTunnel = vi.fn(async () => {});
    expect(await runCli(['service', 'uninstall'], { ...t.deps, serviceManager, removeAgyHooks, stopTunnel })).toBe(0);
    expect(removeAgyHooks).toHaveBeenCalledTimes(1);
    expect(stopTunnel).toHaveBeenCalledTimes(1);
  });
  it('reports unsupported platforms with exit 1', async () => {
    const t = mk();
    const { getServiceManager } = await import('../src/platform/index.js');
    expect(await runCli(['service', 'status'], { ...t.deps, serviceManager: () => getServiceManager('freebsd') })).toBe(1);
    expect(t.err[0]).toMatch(/not supported yet on freebsd/);
  });
});

describe('resolveExecStart', () => {
  it('uses node plus the absolute script outside SEA', () => {
    expect(resolveExecStart(false, '/usr/bin/node', '/opt/helm/dist/index.js')).toEqual([
      '/usr/bin/node',
      path.resolve('/opt/helm/dist/index.js'),
      'serve',
    ]);
  });
  it('refuses TypeScript sources', () => {
    expect(() => resolveExecStart(false, '/usr/bin/node', '/x/src/index.ts')).toThrow(/npm run build/);
  });
  it('uses only the binary under SEA', () => {
    expect(resolveExecStart(true, '/usr/local/bin/tillr-daemon', '/ignored')).toEqual(['/usr/local/bin/tillr-daemon', 'serve']);
  });
});
