import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Backward compatibility with the pre-rename "shellgui" names.
 * - Env vars: `HELM_X` wins, `SHELLGUI_X` is still honoured.
 * - Dirs: `~/.config/shellgui` and `~/.local/share/shellgui` are moved to `.../helm` once.
 */

/** Reads `HELM_<name>`, falling back to the legacy `SHELLGUI_<name>`. */
export function helmEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`HELM_${name}`] ?? env[`SHELLGUI_${name}`];
}

function exists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns `<base>/helm`. If it does not exist yet but `<base>/shellgui` does, the legacy dir is
 * renamed to the new one; when the rename fails the legacy dir is returned so data stays readable.
 */
export function resolveHelmDir(base: string): string {
  const next = path.join(base, 'helm');
  const legacy = path.join(base, 'shellgui');
  if (exists(next) || !exists(legacy)) return next;
  try {
    fs.renameSync(legacy, next);
    return next;
  } catch (err) {
    console.warn(`[legacy] Could not move ${legacy} to ${next}; keeping the legacy path:`, err);
    return legacy;
  }
}

/** `~/.config/helm` (migrated from `~/.config/shellgui` on first use). */
export function helmConfigDir(home: string = os.homedir()): string {
  return resolveHelmDir(path.join(home, '.config'));
}

/** `~/.local/share/helm` (migrated from `~/.local/share/shellgui` on first use). */
export function helmDataDir(home: string = os.homedir()): string {
  return resolveHelmDir(path.join(home, '.local', 'share'));
}

/**
 * Rewrites a stored absolute path that points into the legacy data dir (e.g. `generalDir` in an
 * old config.json) to the new location once the legacy dir has been moved.
 */
export function remapLegacyDataPath(p: string, home: string = os.homedir()): string {
  const legacy = path.join(home, '.local', 'share', 'shellgui');
  if (p !== legacy && !p.startsWith(legacy + path.sep)) return p;
  if (exists(legacy)) return p;
  return path.join(home, '.local', 'share', 'helm') + p.slice(legacy.length);
}
