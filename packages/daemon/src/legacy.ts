import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configBase, dataBase, pathFor, type DirOptions } from './platformDirs.js';

/**
 * Backward compatibility with the pre-rename "helm" and "shellgui" names.
 * - Env vars: `TILLR_X` wins, then `HELM_X`, then `SHELLGUI_X`.
 * - Dirs: entries of `~/.config/helm` and `~/.config/shellgui` are moved to `~/.config/tillr` by
 *   `migrateLegacyConfigDir` (called only from the daemon entry point); `worktrees/` and the legacy
 *   `~/.local/share/{helm,shellgui}` stay put.
 */

/** Reads `TILLR_<name>`, falling back to the legacy `HELM_<name>`, then `SHELLGUI_<name>`. */
export function tillrEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`TILLR_${name}`] ?? env[`HELM_${name}`] ?? env[`SHELLGUI_${name}`];
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Entries of the legacy config dirs that must never move (session cwds / git worktree paths). */
const PINNED_CONFIG_ENTRIES = new Set(['worktrees']);

/** Legacy config dir names, newest first. */
const LEGACY_NAMES = ['helm', 'shellgui'] as const;

/**
 * `~/.config/tillr` (`%APPDATA%\\tillr` on Windows). Pure: never touches the filesystem. Falls back to the legacy
 * `~/.config/helm`, then `~/.config/shellgui`, when `~/.config/tillr/config.json` is missing:
 * first to a legacy dir holding a `config.json`, otherwise (only if the new dir is missing) to the
 * first legacy dir that exists (e.g. the startup migration could not run).
 */
export function tillrConfigDir(home: string = os.homedir(), opts: Omit<DirOptions, 'home'> = {}): string {
  const o = { ...opts, home, platform: opts.platform ?? process.platform };
  const p = pathFor(o.platform);
  const next = p.join(configBase(o), 'tillr');
  // The helm/shellgui names never shipped on Windows: no legacy fallback there.
  if (o.platform === 'win32') return next;
  const legacy = LEGACY_NAMES.map((n) => p.join(configBase(o), n));
  // A failed move can leave config.json behind; never fall through to a fresh token.
  if (!exists(p.join(next, 'config.json'))) {
    const withConfig = legacy.find((d) => exists(p.join(d, 'config.json')));
    if (withConfig) return withConfig;
  }
  if (!exists(next)) return legacy.find(exists) ?? next;
  return next;
}

/** Worktrees stay where they are: oldest existing legacy location, else `~/.config/tillr/worktrees` (`%LOCALAPPDATA%\\tillr\\worktrees` on Windows). */
export function tillrWorktreesDir(home: string = os.homedir(), opts: Omit<DirOptions, 'home'> = {}): string {
  const o = { ...opts, home, platform: opts.platform ?? process.platform };
  const p = pathFor(o.platform);
  if (o.platform === 'win32') return p.join(dataBase(o), 'tillr', 'worktrees');
  const candidates = [...LEGACY_NAMES].reverse().map((n) => p.join(configBase(o), n, 'worktrees'));
  return candidates.find(exists) ?? p.join(configBase(o), 'tillr', 'worktrees');
}

/** Not migrated (General folder is a session cwd): oldest existing legacy dir, else `~/.local/share/tillr` (`%LOCALAPPDATA%\\tillr` on Windows). */
export function tillrDataDir(home: string = os.homedir(), opts: Omit<DirOptions, 'home'> = {}): string {
  const o = { ...opts, home, platform: opts.platform ?? process.platform };
  const p = pathFor(o.platform);
  if (o.platform === 'win32') return p.join(dataBase(o), 'tillr');
  const candidates = [...LEGACY_NAMES].reverse().map((n) => p.join(dataBase(o), n));
  return candidates.find(exists) ?? p.join(dataBase(o), 'tillr');
}

export interface MigrationResult {
  moved: string[];
  leftBehind: string[];
}

/**
 * Daemon-startup only. Moves entries of `~/.config/helm`, then `~/.config/shellgui`, that are
 * missing from `~/.config/tillr`; conflicting entries and `worktrees/` stay in the legacy dir,
 * with a warning. Never overwrites, never throws.
 */
export function migrateLegacyConfigDir(
  home: string = os.homedir(),
  opts: Omit<DirOptions, 'home'> = {},
): MigrationResult {
  const result: MigrationResult = { moved: [], leftBehind: [] };
  // No legacy helm/shellgui dirs ever existed on Windows.
  if ((opts.platform ?? process.platform) === 'win32') return result;
  const next = path.join(home, '.config', 'tillr');
  for (const name of LEGACY_NAMES) {
    const legacy = path.join(home, '.config', name);
    if (!exists(legacy)) continue;
    try {
      fs.mkdirSync(next, { recursive: true });
    } catch (err) {
      console.warn(`[legacy] Cannot create ${next}; keeping ${legacy}:`, err);
      continue;
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(legacy);
    } catch (err) {
      console.warn(`[legacy] Cannot read ${legacy}; skipping migration:`, err);
      continue;
    }
    const leftBehind: string[] = [];
    for (const entry of entries) {
      if (PINNED_CONFIG_ENTRIES.has(entry)) continue;
      const from = path.join(legacy, entry);
      const to = path.join(next, entry);
      if (exists(to)) {
        leftBehind.push(entry);
        continue;
      }
      try {
        fs.renameSync(from, to);
        result.moved.push(entry);
      } catch {
        leftBehind.push(entry);
      }
    }
    for (const e of leftBehind) if (!result.leftBehind.includes(e)) result.leftBehind.push(e);
    if (leftBehind.length > 0) {
      console.warn(
        `[legacy] Left in ${legacy} (already present in ${next} or not movable): ${leftBehind.join(', ')}`,
      );
    }
  }
  return result;
}
