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

export async function validateProjectCwd(cwd: string): Promise<string> {
  if (!cwd || !cwd.trim()) {
    throw new InvalidCwdError('cwd is required');
  }
  const resolved = path.resolve(cwd);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new InvalidCwdError(`Not a directory: ${resolved}`);
    }
    return resolved;
  } catch (err) {
    if (err instanceof InvalidCwdError) throw err;
    throw new InvalidCwdError(`Directory does not exist: ${resolved}`);
  }
}
