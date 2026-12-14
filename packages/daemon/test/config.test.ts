import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateConfig } from '../src/config.js';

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
});
