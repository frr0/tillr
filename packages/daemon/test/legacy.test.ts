import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateConfigWithStatus, defaultConfigPath, defaultGeneralDir } from '../src/config.js';
import { defaultWorktreesRoot } from '../src/checkpoints.js';
import {
  helmConfigDir,
  helmDataDir,
  tillrEnv,
  helmWorktreesDir,
  migrateLegacyConfigDir,
} from '../src/legacy.js';

describe('legacy shellgui compatibility', () => {
  let home: string;
  const legacyCfg = () => path.join(home, '.config', 'shellgui');
  const newCfg = () => path.join(home, '.config', 'helm');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-legacy-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('tillrEnv prefers TILLR_, then HELM_, then SHELLGUI_', () => {
    expect(tillrEnv('X', { TILLR_X: 't', HELM_X: 'a', SHELLGUI_X: 'b' })).toBe('t');
    expect(tillrEnv('X', { HELM_X: 'a', SHELLGUI_X: 'b' })).toBe('a');
    expect(tillrEnv('X', { SHELLGUI_X: 'b' })).toBe('b');
    expect(tillrEnv('X', {})).toBeUndefined();
  });

  it('loadConfig and default path helpers never move or create directories', async () => {
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'shellgui', 'General'), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{"x":1}');
    const snapshot = () => fs.readdirSync(path.join(home, '.config')).sort().join(',');
    const before = snapshot();
    defaultConfigPath();
    defaultGeneralDir();
    defaultWorktreesRoot();
    helmConfigDir();
    // Legacy config is invalid -> a fresh one is written, but into the fallback (legacy) dir only.
    await loadOrCreateConfigWithStatus();
    expect(snapshot()).toBe(before);
    expect(fs.existsSync(newCfg())).toBe(false);
    expect(fs.existsSync(path.join(home, '.local', 'share', 'helm'))).toBe(false);
  });

  it('migration moves legacy entries into a missing new dir, except worktrees', () => {
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{"a":1}');
    const res = migrateLegacyConfigDir(home);
    expect(res.moved).toEqual(['config.json']);
    expect(fs.readFileSync(path.join(newCfg(), 'config.json'), 'utf8')).toBe('{"a":1}');
    expect(fs.existsSync(path.join(legacyCfg(), 'worktrees'))).toBe(true);
    expect(fs.existsSync(path.join(newCfg(), 'worktrees'))).toBe(false);
  });

  it('with both dirs present, moves missing entries and warns about conflicts', () => {
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), 'old');
    fs.writeFileSync(path.join(newCfg(), 'config.json'), 'new');
    fs.writeFileSync(path.join(legacyCfg(), 'pins.json'), 'pins');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = migrateLegacyConfigDir(home);
    expect(res.moved).toEqual(['pins.json']);
    expect(res.leftBehind).toEqual(['config.json']);
    expect(fs.readFileSync(path.join(newCfg(), 'config.json'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(legacyCfg(), 'config.json'), 'utf8')).toBe('old');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('config.json'));
  });

  it('keeps config.json in legacy and resolves to it when rename fails', () => {
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{"a":1}');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = migrateLegacyConfigDir(home);
    expect(res.moved).toEqual([]);
    expect(res.leftBehind).toEqual(['config.json']);
    expect(fs.existsSync(path.join(legacyCfg(), 'config.json'))).toBe(true);
    expect(helmConfigDir(home)).toBe(legacyCfg());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('config.json'));
  });

  it('counts dangling symlinks as existing conflicts', () => {
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'link'), 'x');
    fs.symlinkSync('/nonexistent-target', path.join(newCfg(), 'link'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(migrateLegacyConfigDir(home).leftBehind).toEqual(['link']);
  });

  it('is a no-op without a legacy dir', () => {
    expect(migrateLegacyConfigDir(home)).toEqual({ moved: [], leftBehind: [] });
    expect(fs.existsSync(newCfg())).toBe(false);
  });

  it('worktrees and data dir resolve to the legacy location when it exists', () => {
    expect(helmWorktreesDir(home)).toBe(path.join(newCfg(), 'worktrees'));
    expect(helmDataDir(home)).toBe(path.join(home, '.local', 'share', 'helm'));
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'shellgui'), { recursive: true });
    expect(helmWorktreesDir(home)).toBe(path.join(legacyCfg(), 'worktrees'));
    expect(helmDataDir(home)).toBe(path.join(home, '.local', 'share', 'shellgui'));
  });
});
