import fs from 'node:fs/promises';
import path from 'node:path';
import { tillrConfigDir } from './legacy.js';

export function defaultWorktreeProjectsPath(): string {
  return path.join(tillrConfigDir(), 'worktree-projects.json');
}

/** A worktree created from a worktree session points at another worktree. */
const MAX_DEPTH = 3;

/** Maps session worktrees back to their main project folder. */
export class WorktreeProjectStore {
  private queue: Promise<unknown> = Promise.resolve();
  private loaded?: Promise<Map<string, string>>;
  /** cwd -> worktree directory name, or null when outside the worktrees root. */
  private readonly names = new Map<string, string | null>();

  constructor(
    private readonly worktreesRoot: string,
    private readonly filePath: string = defaultWorktreeProjectsPath(),
  ) {}

  record(worktreePath: string, projectCwd: string): Promise<void> {
    const run = this.queue.then(async () => {
      const projects = await this.load();
      const key = path.resolve(worktreePath);
      if (projects.get(key) === projectCwd) return;
      const next = new Map(projects).set(key, projectCwd);
      await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify({ projects: Object.fromEntries(next) }, null, 2) + '\n', {
        mode: 0o600,
      });
      await fs.rename(tmpPath, this.filePath);
      // Only after the write, so that a failed one is retried.
      projects.set(key, projectCwd);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Project folder of a cwd inside a session worktree. Never throws. */
  async resolve(cwd: string): Promise<string | undefined> {
    try {
      let current = cwd;
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        const name = await this.worktreeName(current);
        if (!name) return depth > 0 ? current : undefined;
        const project = await this.projectOf(path.resolve(this.worktreesRoot, name));
        if (!project) return undefined;
        current = project;
      }
      return (await this.worktreeName(current)) ? undefined : current;
    } catch {
      return undefined;
    }
  }

  private async worktreeName(cwd: string): Promise<string | null> {
    if (!cwd) return null;
    let name = this.names.get(cwd);
    if (name === undefined) {
      const relative = path.relative(await realPath(this.worktreesRoot), await realPath(cwd));
      const first = relative.split(path.sep)[0];
      name = !first || first === '..' || path.isAbsolute(relative) ? null : first;
      this.names.set(cwd, name);
    }
    return name;
  }

  private async projectOf(worktree: string): Promise<string | undefined> {
    const stored = (await this.load().catch(() => undefined))?.get(worktree);
    if (stored) return stored;
    const derived = await deriveFromGit(worktree);
    // Stored so that it survives removal of the worktree.
    if (derived) await this.record(worktree, derived).catch(() => {});
    return derived;
  }

  private load(): Promise<Map<string, string>> {
    this.loaded ??= this.read().catch((err) => {
      this.loaded = undefined;
      throw err;
    });
    return this.loaded;
  }

  private async read(): Promise<Map<string, string>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw err;
    }
    try {
      const projects = (JSON.parse(raw) as { projects?: unknown } | null)?.projects;
      return new Map(
        Object.entries(projects && typeof projects === 'object' ? projects : {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    } catch {
      return new Map();
    }
  }
}

/** realpath of the deepest existing ancestor, so that deleted folders still compare. */
async function realPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await fs.realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(await realPath(parent), path.basename(resolved));
  }
}

/** Reads the `.git` file of a linked worktree; no git subprocess, anything unusual is rejected. */
async function deriveFromGit(worktree: string): Promise<string | undefined> {
  try {
    const dotGit = path.join(worktree, '.git');
    const match = /^gitdir: (.+)$/.exec((await fs.readFile(dotGit, 'utf8')).trim());
    if (!match) return undefined;
    const gitDir = path.resolve(worktree, match[1]);
    const commonDir = path.dirname(path.dirname(gitDir));
    if (path.basename(path.dirname(gitDir)) !== 'worktrees' || path.basename(commonDir) !== '.git') return undefined;
    const back = path.resolve(gitDir, (await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')).trim());
    if ((await fs.realpath(back)) !== (await fs.realpath(dotGit))) return undefined;
    return await fs.realpath(path.dirname(commonDir));
  } catch {
    return undefined;
  }
}
