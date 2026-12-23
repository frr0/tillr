import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Backward compatibility with the pre-rename "shellgui" names.
 * - Env vars: `TILLR_X` wins, then `HELM_X`, then `SHELLGUI_X`.
 * - Dirs: `~/.config/shellgui` entries are moved to `~/.config/helm` by `migrateLegacyConfigDir`
 *   (called only from the daemon entry point); `worktrees/` and `~/.local/share/shellgui` stay put.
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

/** Entries of the legacy config dir that must never move (session cwds / git worktree paths). */
const PINNED_CONFIG_ENTRIES = new Set(['worktrees']);

/**
 * `~/.config/helm`. Pure: never touches the filesystem. Falls back to the legacy
 * `~/.config/shellgui` only when the new dir is missing and the legacy one exists
 * (e.g. the startup migration could not run).
 */
export function helmConfigDir(home: string = os.homedir()): string {
  const next = path.join(home, '.config', 'helm');
  const legacy = path.join(home, '.config', 'shellgui');
  if (!exists(next)) return exists(legacy) ? legacy : next;
  // A failed move can leave config.json behind; never fall through to a fresh token.
  if (!exists(path.join(next, 'config.json')) && exists(path.join(legacy, 'config.json'))) return legacy;
  return next;
}

/** Worktrees stay where they are: legacy dir if it exists, else the new one. */
export function helmWorktreesDir(home: string = os.homedir()): string {
  const legacy = path.join(home, '.config', 'shellgui', 'worktrees');
  return exists(legacy) ? legacy : path.join(home, '.config', 'helm', 'worktrees');
}

/** Not migrated (General folder is a session cwd): legacy dir if it exists, else `~/.local/share/helm`. */
export function helmDataDir(home: string = os.homedir()): string {
  const legacy = path.join(home, '.local', 'share', 'shellgui');
  return exists(legacy) ? legacy : path.join(home, '.local', 'share', 'helm');
}

export interface MigrationResult {
  moved: string[];
  leftBehind: string[];
}

/**
 * Daemon-startup only. Moves entries of `~/.config/shellgui` that are missing from
 * `~/.config/helm`; conflicting entries and `worktrees/` stay in the legacy dir, with a warning.
 */
export function migrateLegacyConfigDir(home: string = os.homedir()): MigrationResult {
  const result: MigrationResult = { moved: [], leftBehind: [] };
  const legacy = path.join(home, '.config', 'shellgui');
  const next = path.join(home, '.config', 'helm');
  if (!exists(legacy)) return result;
  try {
    fs.mkdirSync(next, { recursive: true });
  } catch (err) {
    console.warn(`[legacy] Cannot create ${next}; keeping ${legacy}:`, err);
    return result;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(legacy);
  } catch (err) {
    console.warn(`[legacy] Cannot read ${legacy}; skipping migration:`, err);
    return result;
  }
  for (const entry of entries) {
    if (PINNED_CONFIG_ENTRIES.has(entry)) continue;
    const from = path.join(legacy, entry);
    const to = path.join(next, entry);
    if (exists(to)) {
      result.leftBehind.push(entry);
      continue;
    }
    try {
      fs.renameSync(from, to);
      result.moved.push(entry);
    } catch {
      result.leftBehind.push(entry);
    }
  }
  if (result.leftBehind.length > 0) {
    console.warn(
      `[legacy] Left in ${legacy} (already present in ${next} or not movable): ${result.leftBehind.join(', ')}`,
    );
  }
  return result;
}
