import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProjectInfo } from '@shellgui/shared';

export class InvalidCwdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCwdError';
  }
}

export async function listProjects(projectsRoot: string): Promise<ProjectInfo[]> {
  try {
    const entries = await fs.readdir(projectsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => ({
        name: entry.name,
        path: path.join(projectsRoot, entry.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

const SAFE_PROJECT_NAME = /^[a-zA-Z0-9._-]+$/;

export async function createProject(projectsRoot: string, name: string): Promise<ProjectInfo> {
  const trimmed = name.trim();
  if (!trimmed || !SAFE_PROJECT_NAME.test(trimmed) || trimmed.includes('..') || trimmed.startsWith('.')) {
    throw new InvalidCwdError('Invalid project folder name (use letters, numbers, -, _, .)');
  }
  const fullPath = path.join(projectsRoot, trimmed);
  await fs.mkdir(fullPath, { recursive: true });
  return { name: trimmed, path: fullPath };
}

function isInside(target: string, root: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target === root || target.startsWith(prefix);
}

/** Creates the neutral "General" folder if needed and returns its real path. */
export async function ensureGeneralDir(generalDir: string): Promise<string> {
  await fs.mkdir(generalDir, { recursive: true });
  return fs.realpath(generalDir);
}

/** Accepts directories under General, worktrees, projectsRoot, or the user's home directory. */
export async function validateProjectCwd(
  cwd: string,
  projectsRoot?: string,
  generalDir?: string,
  worktreesRoot?: string,
  homeDir?: string,
): Promise<string> {
  if (!cwd || !cwd.trim()) {
    throw new InvalidCwdError('cwd is required');
  }
  const resolved = path.resolve(cwd);
  let realCwd: string;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new InvalidCwdError(`Not a directory: ${resolved}`);
    }
    realCwd = await fs.realpath(resolved);
  } catch (err) {
    if (err instanceof InvalidCwdError) throw err;
    throw new InvalidCwdError(`Directory does not exist: ${resolved}`);
  }

  if (generalDir) {
    const realGeneral = await fs.realpath(path.resolve(generalDir)).catch(() => null);
    if (realGeneral && isInside(realCwd, realGeneral)) return realCwd;
  }

  if (worktreesRoot) {
    const realWorktreesRoot = await fs.realpath(path.resolve(worktreesRoot)).catch(() => null);
    if (realWorktreesRoot && isInside(realCwd, realWorktreesRoot)) return realCwd;
  }

  let realProjectsRoot: string | null = null;
  if (projectsRoot) {
    realProjectsRoot = await fs.realpath(path.resolve(projectsRoot)).catch(() => null);
    if (realProjectsRoot && isInside(realCwd, realProjectsRoot)) return realCwd;
  }

  const realHome = await fs.realpath(path.resolve(homeDir ?? os.homedir())).catch(() => null);
  // A home that resolves to the filesystem root (unset HOME, service users) would allow everything.
  const homeAllowed = realHome !== null && realHome !== path.parse(realHome).root;
  if (homeAllowed && isInside(realCwd, realHome)) return realCwd;

  // Legacy: with no projectsRoot configured, no confinement applies.
  if (!projectsRoot) return realCwd;

  throw new InvalidCwdError(
    `cwd must be inside your home directory (${realHome ?? homeDir ?? os.homedir()}) or projectsRoot (${realProjectsRoot ?? projectsRoot})`,
  );
}
