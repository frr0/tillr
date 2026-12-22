import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateConfig, readPermissions } from '../src/config.js';
import { DEFAULT_PERMISSION_POLICY } from '@shellgui/shared';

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
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-cfg-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates config with 64-char hex token and uses detected Tailscale IP', async () => {
    const configPath = path.join(tmpDir, 'config.json');
    const cfg = await loadOrCreateConfig({
      configPath,
      detectTailscaleIp: () => '100.88.1.5',
    });

    expect(cfg.host).toBe('100.88.1.5');
    expect(cfg.port).toBe(7890);
    expect(cfg.projectsRoot).toBe('/home/francesco/Progetti');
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

  it('tightens an existing config file to 0600 on load', async () => {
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
