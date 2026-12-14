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
