import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateConfigWithStatus, defaultConfigPath, defaultGeneralDir } from '../src/config.js';
import { defaultWorktreesRoot } from '../src/checkpoints.js';
import {
  tillrConfigDir,
  tillrDataDir,
  tillrEnv,
  tillrWorktreesDir,
  migrateLegacyConfigDir,
} from '../src/legacy.js';

describe('legacy helm/shellgui compatibility', () => {
  let home: string;
  const legacyCfg = () => path.join(home, '.config', 'shellgui');
  const helmCfg = () => path.join(home, '.config', 'helm');
  const newCfg = () => path.join(home, '.config', 'tillr');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-legacy-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // Legacy dir migration is POSIX-only by design; Windows uses APPDATA/LOCALAPPDATA (see platformDirs tests).
  const posixIt = it.skipIf(process.platform === 'win32');

  it('tillrEnv prefers TILLR_, then HELM_, then SHELLGUI_', () => {
    expect(tillrEnv('X', { TILLR_X: 't', HELM_X: 'a', SHELLGUI_X: 'b' })).toBe('t');
    expect(tillrEnv('X', { HELM_X: 'a', SHELLGUI_X: 'b' })).toBe('a');
    expect(tillrEnv('X', { SHELLGUI_X: 'b' })).toBe('b');
    expect(tillrEnv('X', {})).toBeUndefined();
  });

  posixIt('loadConfig and default path helpers never move or create directories', async () => {
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'shellgui', 'General'), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{"x":1}');
    const snapshot = () => fs.readdirSync(path.join(home, '.config')).sort().join(',');
    const before = snapshot();
    defaultConfigPath();
    defaultGeneralDir();
    defaultWorktreesRoot();
    tillrConfigDir();
    // Legacy config is invalid -> a fresh one is written, but into the fallback (legacy) dir only.
    await loadOrCreateConfigWithStatus();
    expect(snapshot()).toBe(before);
    expect(fs.existsSync(newCfg())).toBe(false);
    expect(fs.existsSync(path.join(home, '.local', 'share', 'tillr'))).toBe(false);
  });

  posixIt('migration moves legacy entries into a missing new dir, except worktrees', () => {
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{"a":1}');
    const res = migrateLegacyConfigDir(home);
    expect(res.moved).toEqual(['config.json']);
    expect(fs.readFileSync(path.join(newCfg(), 'config.json'), 'utf8')).toBe('{"a":1}');
    expect(fs.existsSync(path.join(legacyCfg(), 'worktrees'))).toBe(true);
    expect(fs.existsSync(path.join(newCfg(), 'worktrees'))).toBe(false);
  });

  posixIt('with both dirs present, moves missing entries and warns about conflicts', () => {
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

  posixIt('keeps config.json in legacy and resolves to it when rename fails', () => {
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
    expect(tillrConfigDir(home)).toBe(legacyCfg());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('config.json'));
  });

  posixIt('counts dangling symlinks as existing conflicts', () => {
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'link'), 'x');
    fs.symlinkSync('/nonexistent-target', path.join(newCfg(), 'link'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(migrateLegacyConfigDir(home).leftBehind).toEqual(['link']);
  });

  posixIt('is a no-op without a legacy dir', () => {
    expect(migrateLegacyConfigDir(home)).toEqual({ moved: [], leftBehind: [] });
    expect(fs.existsSync(newCfg())).toBe(false);
  });

  posixIt('worktrees and data dir resolve to the legacy location when it exists', () => {
    expect(tillrWorktreesDir(home)).toBe(path.join(newCfg(), 'worktrees'));
    expect(tillrDataDir(home)).toBe(path.join(home, '.local', 'share', 'tillr'));
    fs.mkdirSync(path.join(legacyCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'shellgui'), { recursive: true });
    expect(tillrWorktreesDir(home)).toBe(path.join(legacyCfg(), 'worktrees'));
    expect(tillrDataDir(home)).toBe(path.join(home, '.local', 'share', 'shellgui'));
  });

  posixIt('config dir resolves tillr, then helm, then shellgui', () => {
    expect(tillrConfigDir(home)).toBe(newCfg());
    fs.mkdirSync(legacyCfg(), { recursive: true });
    expect(tillrConfigDir(home)).toBe(legacyCfg());
    fs.mkdirSync(helmCfg(), { recursive: true });
    expect(tillrConfigDir(home)).toBe(helmCfg());
    fs.mkdirSync(newCfg(), { recursive: true });
    expect(tillrConfigDir(home)).toBe(newCfg());
  });

  posixIt('config dir falls back to the legacy dir still holding config.json', () => {
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.mkdirSync(helmCfg(), { recursive: true });
    fs.writeFileSync(path.join(helmCfg(), 'config.json'), '{}');
    expect(tillrConfigDir(home)).toBe(helmCfg());
    fs.writeFileSync(path.join(newCfg(), 'config.json'), '{}');
    expect(tillrConfigDir(home)).toBe(newCfg());
  });

  posixIt('migrates helm into tillr, keeping worktrees and never overwriting', () => {
    fs.mkdirSync(path.join(helmCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.writeFileSync(path.join(helmCfg(), 'config.json'), 'helm-cfg');
    fs.writeFileSync(path.join(helmCfg(), 'pins.json'), 'pins');
    fs.writeFileSync(path.join(newCfg(), 'pins.json'), 'keep');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = migrateLegacyConfigDir(home);
    expect(res.moved).toEqual(['config.json']);
    expect(res.leftBehind).toEqual(['pins.json']);
    expect(fs.readFileSync(path.join(newCfg(), 'pins.json'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(helmCfg(), 'worktrees'))).toBe(true);
    expect(fs.existsSync(path.join(newCfg(), 'worktrees'))).toBe(false);
    // Idempotent: a second run moves nothing.
    expect(migrateLegacyConfigDir(home).moved).toEqual([]);
  });

  posixIt('migrates both helm and shellgui, helm entries winning conflicts', () => {
    fs.mkdirSync(helmCfg(), { recursive: true });
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.writeFileSync(path.join(helmCfg(), 'config.json'), 'helm');
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), 'shellgui');
    fs.writeFileSync(path.join(legacyCfg(), 'pins.json'), 'pins');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = migrateLegacyConfigDir(home);
    expect(res.moved.sort()).toEqual(['config.json', 'pins.json']);
    expect(fs.readFileSync(path.join(newCfg(), 'config.json'), 'utf8')).toBe('helm');
    expect(fs.readFileSync(path.join(legacyCfg(), 'config.json'), 'utf8')).toBe('shellgui');
  });

  posixIt('worktrees and data dir prefer the oldest existing legacy location', () => {
    fs.mkdirSync(path.join(helmCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', 'helm'), { recursive: true });
    expect(tillrWorktreesDir(home)).toBe(path.join(helmCfg(), 'worktrees'));
    expect(tillrDataDir(home)).toBe(path.join(home, '.local', 'share', 'helm'));
  });

  posixIt('missing tillr dir prefers the legacy dir holding config.json', () => {
    fs.mkdirSync(path.join(helmCfg(), 'worktrees'), { recursive: true });
    fs.mkdirSync(legacyCfg(), { recursive: true });
    fs.writeFileSync(path.join(legacyCfg(), 'config.json'), '{}');
    expect(tillrConfigDir(home)).toBe(legacyCfg());
  });

  posixIt('dedupes leftBehind across legacy dirs', () => {
    for (const d of [helmCfg(), legacyCfg()]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'pins.json'), 'x');
    }
    fs.mkdirSync(newCfg(), { recursive: true });
    fs.writeFileSync(path.join(newCfg(), 'pins.json'), 'keep');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(migrateLegacyConfigDir(home).leftBehind).toEqual(['pins.json']);
  });
});
