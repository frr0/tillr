interface ProjectLocation {
  cwd: string;
  /** Main project folder, when `cwd` is a session worktree. */
  projectCwd?: string;
}

const trimSlashes = (path: string) => path.replace(/\/+$/, '');

export function folderName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

export function projectNameOf({ cwd, projectCwd }: ProjectLocation): string {
  return folderName(projectCwd || cwd);
}

export function isWorktree({ cwd, projectCwd }: ProjectLocation): boolean {
  return Boolean(projectCwd) && trimSlashes(projectCwd!) !== trimSlashes(cwd);
}
