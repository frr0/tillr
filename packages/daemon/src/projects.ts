import fs from 'node:fs/promises';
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

/** Accepts project, General, and daemon-owned worktree directories under their configured roots. */
export async function validateProjectCwd(
  cwd: string,
  projectsRoot?: string,
  generalDir?: string,
  worktreesRoot?: string,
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

  if (projectsRoot) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(path.resolve(projectsRoot));
    } catch {
      throw new InvalidCwdError(`Projects root does not exist: ${projectsRoot}`);
    }
    if (!isInside(realCwd, realRoot)) {
      throw new InvalidCwdError(`cwd must be inside projectsRoot (${realRoot})`);
    }
  }

  return realCwd;
}
