import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultProjectsRoot, loadOrCreateConfig, readPermissions } from '../src/config.js';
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
