import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  bindHostFor,
  defaultProjectsRoot,
  loadOrCreateConfig,
  parseRemoteAddress,
  readPermissions,
  saveConfigAtomic,
} from '../src/config.js';
import { DEFAULT_PERMISSION_POLICY } from '@tillr/shared';

describe('readPermissions', () => {
  it('accepts valid policies and warns without exposing malformed values', () => {
    expect(readPermissions({ preset: 'strict', rules: [{ effect: 'deny', command: 'secret*' }] })).toEqual({
      preset: 'strict',
      rules: [{ effect: 'deny', command: 'secret*' }],
    });
    expect(readPermissions(undefined)).toEqual(DEFAULT_PERMISSION_POLICY);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(readPermissions({ preset: 'strict', rules: 'private-value' })).toEqual(DEFAULT_PERMISSION_POLICY);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/invalid permissions config/i));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private-value');
    warn.mockRestore();
  });
});

describe('loadOrCreateConfig', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-cfg-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('loads remoteAccess only when it is a boolean', async () => {
    const base = { host: '100.64.0.5', port: 7890, authToken: 'tok', projectsRoot: tmpDir };
    const load = async (extra: object) => {
      const configPath = path.join(tmpDir, `c-${Math.random()}.json`);
      await fs.writeFile(configPath, JSON.stringify({ ...base, ...extra }));
      return loadOrCreateConfig({ configPath, detectTailscaleIp: () => null });
    };
    expect((await load({ remoteAccess: false })).remoteAccess).toBe(false);
    expect((await load({ remoteAccess: true })).remoteAccess).toBe(true);
    expect('remoteAccess' in (await load({}))).toBe(false);
    expect('remoteAccess' in (await load({ remoteAccess: 'no' }))).toBe(false);
  });

  it('keeps an unknown remoteTunnel but ignores it, and binds loopback for cloudflare', async () => {
    const base = { host: '100.64.0.5', port: 7890, authToken: 'tok', projectsRoot: tmpDir };
    const load = async (remoteTunnel: string) => {
      const configPath = path.join(tmpDir, `t-${remoteTunnel}.json`);
      await fs.writeFile(configPath, JSON.stringify({ ...base, remoteTunnel }));
      return loadOrCreateConfig({ configPath, detectTailscaleIp: () => null });
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = await load('ngrok');
    expect(unknown).toMatchObject({ remoteTunnel: 'ngrok' });
    expect(bindHostFor(unknown)).toBe('100.64.0.5');
    expect(warn).toHaveBeenCalledWith('[config] Ignoring unknown remoteTunnel.');
    warn.mockRestore();
    expect(bindHostFor(await load('cloudflare'))).toBe('127.0.0.1');
  });

  it('creates config with 64-char hex token and uses detected Tailscale IP', async () => {
    const configPath = path.join(tmpDir, 'config.json');
    const cfg = await loadOrCreateConfig({
      configPath,
      detectTailscaleIp: () => '100.88.1.5',
    });

    expect(cfg.host).toBe('100.88.1.5');
    expect(cfg.port).toBe(7890);
    expect(cfg.projectsRoot).toBe(defaultProjectsRoot());
    if (process.platform !== 'win32') expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    expect(cfg.authToken).toMatch(/^[0-9a-f]{64}$/);

    const reloaded = await loadOrCreateConfig({
      configPath,
      detectTailscaleIp: () => '100.99.9.9',
    });
    expect(reloaded.authToken).toBe(cfg.authToken);
    expect(reloaded.host).toBe('100.88.1.5');
  });

  it('falls back to 127.0.0.1 when Tailscale IP detection returns null', async () => {
    const configPath = path.join(tmpDir, 'config.json');
    const cfg = await loadOrCreateConfig({
      configPath,
      detectTailscaleIp: () => null,
    });
    expect(cfg.host).toBe('127.0.0.1');
  });

  // POSIX-only by nature: asserts 0600 mode bits
  it.skipIf(process.platform === 'win32')('tightens an existing config file to 0600 on load', async () => {
    const configPath = path.join(tmpDir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({
        host: '127.0.0.1',
        port: 7890,
        authToken: 'a'.repeat(64),
        projectsRoot: tmpDir,
        providerKeys: { codex: 'sk-existing-secret' },
      }),
      { mode: 0o644 },
    );
    await fs.chmod(configPath, 0o644);
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o644);

    await loadOrCreateConfig({ configPath, detectTailscaleIp: () => null });
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
  });
});

describe('defaultProjectsRoot', () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'helm-home-'));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  it('prefers TILLR_PROJECTS_ROOT', () => {
    vi.stubEnv('TILLR_PROJECTS_ROOT', '/srv/code');
    expect(defaultProjectsRoot(home)).toBe('/srv/code');
  });

  it('uses ~/Progetti when it exists', async () => {
    vi.stubEnv('TILLR_PROJECTS_ROOT', '');
    delete process.env.TILLR_PROJECTS_ROOT;
    delete process.env.SHELLGUI_PROJECTS_ROOT;
    await fs.mkdir(path.join(home, 'Progetti'));
    expect(defaultProjectsRoot(home)).toBe(path.join(home, 'Progetti'));
  });

  it('falls back to the home directory', () => {
    delete process.env.TILLR_PROJECTS_ROOT;
    delete process.env.SHELLGUI_PROJECTS_ROOT;
    expect(defaultProjectsRoot(home)).toBe(home);
  });
});

describe('remote address', () => {
  it('normalizes https URLs and private IPs', () => {
    const cases: Array<[string, string | null]> = [
      ['', null],
      [' HTTPS://PC.Example.com:443/ ', 'https://pc.example.com'],
      ['https://pc.example.com:8443', 'https://pc.example.com:8443'],
      ['https://[FD00:0::1]', 'https://[fd00::1]'],
      ['192.168.1.5', '192.168.1.5'],
      ['10.0.0.1', '10.0.0.1'],
      ['172.16.0.1', '172.16.0.1'],
      ['100.64.0.5', '100.64.0.5'],
      ['[FD00:0::1]', 'fd00::1'],
    ];
    for (const [input, expected] of cases) expect(parseRemoteAddress(input)).toBe(expected);
  });

  it('rejects everything else', () => {
    for (const bad of [
      'http://192.168.1.5', 'ftp://x', '8.8.8.8', 'pc.local', 'pc.tail.ts.net', 'localhost', '127.0.0.1', '::1', '0.0.0.0', '::',
      '192.168.1.5:7890', 'https://localhost', 'https://127.1', 'https://0.0.0.0', 'https://[::1]', 'https://a.example/base',
      'https://user@a.example', 'https://u:p@a.example', 'https://*.example',
    ]) {
      expect(() => parseRemoteAddress(bad), bad).toThrow();
    }
  });

  it('derives the bind host', () => {
    const base = { host: '100.64.0.5', port: 7890, authToken: 't', projectsRoot: '/tmp' };
    expect(bindHostFor(base)).toBe('100.64.0.5');
    expect(bindHostFor({ ...base, remoteAddress: 'https://pc.example.com' })).toBe('127.0.0.1');
    expect(bindHostFor({ ...base, remoteAddress: '192.168.1.5' })).toBe('192.168.1.5');
    expect(bindHostFor({ ...base, host: '0.0.0.0', remoteAddress: '192.168.1.5' })).toBe('0.0.0.0');
    expect(bindHostFor({ ...base, remoteAddress: 'nonsense' })).toBe('100.64.0.5');
  });

  it('round-trips through the loader, keeping an invalid value on disk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-addr-'));
    const configPath = path.join(dir, 'config.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [stored, loaded] of [['https://PC.example.com/', 'https://pc.example.com'], ['http://nope', 'http://nope']]) {
        saveConfigAtomic(configPath, { host: '127.0.0.1', port: 7890, authToken: 't', projectsRoot: dir, remoteAddress: stored });
        const config = await loadOrCreateConfig({ configPath });
        expect(config.remoteAddress).toBe(loaded);
        saveConfigAtomic(configPath, config);
        expect(JSON.parse(await fs.readFile(configPath, 'utf8')).remoteAddress).toBe(loaded);
      }
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
