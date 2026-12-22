import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { helmConfigDir, helmDataDir, helmEnv, remapLegacyDataPath } from '../src/legacy.js';

describe('legacy shellgui compatibility', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-legacy-'));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('helmEnv prefers HELM_ and falls back to SHELLGUI_', () => {
    expect(helmEnv('X', { HELM_X: 'a', SHELLGUI_X: 'b' })).toBe('a');
    expect(helmEnv('X', { SHELLGUI_X: 'b' })).toBe('b');
    expect(helmEnv('X', {})).toBeUndefined();
  });

  it('moves the legacy config dir to the new one once', () => {
    const legacy = path.join(home, '.config', 'shellgui');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'config.json'), '{"a":1}');
    const dir = helmConfigDir(home);
    expect(dir).toBe(path.join(home, '.config', 'helm'));
    expect(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).toBe('{"a":1}');
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('keeps the new dir when both exist and does not create anything when neither does', () => {
    expect(helmConfigDir(home)).toBe(path.join(home, '.config', 'helm'));
    expect(fs.existsSync(path.join(home, '.config', 'helm'))).toBe(false);
    fs.mkdirSync(path.join(home, '.config', 'helm'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'shellgui'), { recursive: true });
    expect(helmConfigDir(home)).toBe(path.join(home, '.config', 'helm'));
    expect(fs.existsSync(path.join(home, '.config', 'shellgui'))).toBe(true);
  });

  it('falls back to the legacy path when the rename fails', () => {
    const legacy = path.join(home, '.local', 'share', 'shellgui');
    fs.mkdirSync(legacy, { recursive: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('EXDEV');
    });
    expect(helmDataDir(home)).toBe(legacy);
  });

  it('remaps stored legacy data paths only once the legacy dir is gone', () => {
    const legacyGeneral = path.join(home, '.local', 'share', 'shellgui', 'General');
    expect(remapLegacyDataPath(legacyGeneral, home)).toBe(path.join(home, '.local', 'share', 'helm', 'General'));
    fs.mkdirSync(legacyGeneral, { recursive: true });
    expect(remapLegacyDataPath(legacyGeneral, home)).toBe(legacyGeneral);
    expect(remapLegacyDataPath('/other/path', home)).toBe('/other/path');
  });
});
