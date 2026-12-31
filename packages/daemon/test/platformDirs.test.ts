import { afterEach, describe, expect, it, vi } from 'vitest';
import { binDir, cacheBase, configBase, dataBase, obsidianConfigDir, prebuiltApkFile, uploadsDir } from '../src/platformDirs.js';
import { migrateLegacyConfigDir, tillrConfigDir, tillrDataDir, tillrWorktreesDir } from '../src/legacy.js';

const win = { platform: 'win32' as const, home: 'C:\\Users\\u', env: { APPDATA: 'C:\\R', LOCALAPPDATA: 'C:\\L' } };
const winFallback = { platform: 'win32' as const, home: 'C:\\Users\\u', env: {} };

describe('platformDirs', () => {
  it('uses APPDATA / LOCALAPPDATA on win32', () => {
    expect(configBase(win)).toBe('C:\\R');
    expect(dataBase(win)).toBe('C:\\L');
    expect(cacheBase(win)).toBe('C:\\L\\tillr\\cache');
    expect(uploadsDir(win)).toBe('C:\\L\\tillr\\cache\\uploads');
    expect(prebuiltApkFile(win)).toBe('C:\\L\\tillr\\cache\\tillr-debug.apk');
    expect(binDir(win)).toBe('C:\\Users\\u\\.local\\bin');
    expect(obsidianConfigDir(win)).toBe('C:\\R\\obsidian');
  });
  it('falls back to home\\AppData on win32', () => {
    expect(configBase(winFallback)).toBe('C:\\Users\\u\\AppData\\Roaming');
    expect(dataBase(winFallback)).toBe('C:\\Users\\u\\AppData\\Local');
    expect(cacheBase(winFallback)).toBe('C:\\Users\\u\\AppData\\Local\\tillr\\cache');
    expect(uploadsDir(winFallback)).toBe('C:\\Users\\u\\AppData\\Local\\tillr\\cache\\uploads');
    expect(prebuiltApkFile(winFallback)).toBe('C:\\Users\\u\\AppData\\Local\\tillr\\cache\\tillr-debug.apk');
  });
  for (const platform of ['linux', 'darwin'] as const) {
    it(`keeps POSIX paths on ${platform}`, () => {
      const o = { platform, home: '/home/u', env: { APPDATA: 'C:\\R' } };
      expect(configBase(o)).toBe('/home/u/.config');
      expect(dataBase(o)).toBe('/home/u/.local/share');
      expect(cacheBase(o)).toBe('/home/u/.cache');
      expect(cacheBase({ ...o, env: { XDG_CACHE_HOME: '/x' } })).toBe('/x');
      expect(cacheBase({ ...o, env: { XDG_CACHE_HOME: 'rel/cache' } })).toBe('/home/u/.cache');
      expect(uploadsDir(o)).toBe('/home/u/.cache/tillr/uploads');
      expect(uploadsDir({ ...o, env: { XDG_CACHE_HOME: '/x' } })).toBe('/x/tillr/uploads');
      expect(prebuiltApkFile(o)).toBe('/home/u/.cache/tillr/tillr-debug.apk');
      expect(prebuiltApkFile({ ...o, env: { XDG_CACHE_HOME: '/x' } })).toBe('/x/tillr/tillr-debug.apk');
      expect(prebuiltApkFile({ ...o, env: { XDG_CACHE_HOME: 'rel/cache' } })).toBe('/home/u/.cache/tillr/tillr-debug.apk');
      expect(binDir(o)).toBe('/home/u/.local/bin');
      expect(obsidianConfigDir(o)).toBe('/home/u/.config/obsidian');
    });
  }
});

describe('legacy dir resolvers', () => {
  it('resolve under APPDATA/LOCALAPPDATA on win32', () => {
    expect(tillrConfigDir('C:\\Users\\u', { platform: 'win32', env: win.env })).toBe('C:\\R\\tillr');
    expect(tillrDataDir('C:\\Users\\u', { platform: 'win32', env: win.env })).toBe('C:\\L\\tillr');
    expect(tillrWorktreesDir('C:\\Users\\u', { platform: 'win32', env: win.env })).toBe('C:\\L\\tillr\\worktrees');
  });
  it('keep POSIX defaults', () => {
    const home = '/nonexistent-home-for-test';
    const o = { platform: 'linux' as const };
    expect(tillrConfigDir(home, o)).toBe(`${home}/.config/tillr`);
    expect(tillrDataDir(home, o)).toBe(`${home}/.local/share/tillr`);
    expect(tillrWorktreesDir(home, o)).toBe(`${home}/.config/tillr/worktrees`);
  });
  describe('with omitted platform', () => {
    afterEach(() => vi.unstubAllEnvs());
    it('falls back to process.platform', () => {
      const orig = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        vi.stubEnv('APPDATA', 'C:\\R');
        vi.stubEnv('LOCALAPPDATA', 'C:\\L');
        expect(tillrConfigDir('C:\\Users\\u')).toBe('C:\\R\\tillr');
        expect(tillrDataDir('C:\\Users\\u')).toBe('C:\\L\\tillr');
        expect(tillrWorktreesDir('C:\\Users\\u')).toBe('C:\\L\\tillr\\worktrees');
        expect(migrateLegacyConfigDir('C:\\Users\\u')).toEqual({ moved: [], leftBehind: [] });
      } finally {
        Object.defineProperty(process, 'platform', orig);
      }
    });
  });
  it('migration is a no-op on win32', () => {
    expect(migrateLegacyConfigDir('C:\\Users\\u', { platform: 'win32' })).toEqual({ moved: [], leftBehind: [] });
  });
});
