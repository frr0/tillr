import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { tillrWorktreesDir } from './legacy.js';
import { isAgentType } from './agents.js';

const execFile = promisify(execFileCallback);
export const MAX_CHECKPOINT_LABEL_LENGTH = 200;
const AUTHOR_ENV = {
  GIT_AUTHOR_NAME: 'tillr',
  GIT_AUTHOR_EMAIL: 'tillr@localhost',
  GIT_COMMITTER_NAME: 'tillr',
  GIT_COMMITTER_EMAIL: 'tillr@localhost',
};

export interface Checkpoint {
  seq: number;
  createdAt: string;
  label?: string;
  filesChanged?: string[];
  ref: string;
  tree: string;
  commit: string;
  /** File contents are stored byte for byte (absent on checkpoints from older versions). */
  verbatim?: boolean;
}

/** Without this, `core.autocrlf` (on by default in Git for Windows) rewrites the user's line endings on restore. */
const VERBATIM_CONFIG = ['-c', 'core.autocrlf=false'];
const VERBATIM_MARKER = 'eol: verbatim';

export interface RestoreResult {
  restoredFiles: string[];
  safetyRef: string;
}

export function defaultWorktreesRoot(): string {
  return tillrWorktreesDir();
}

export class UnbornGitRepositoryError extends Error {
  constructor() {
    super('Cannot create a worktree from a Git repository without a commit');
    this.name = 'UnbornGitRepositoryError';
  }
}

export async function createSessionWorktree(cwd: string, worktreePath: string, branch: string): Promise<string | null> {
  let root: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
    root = stdout.trim();
  } catch {
    return null;
  }
  try {
    await execFile('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' });
  } catch {
    throw new UnbornGitRepositoryError();
  }
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await execFile('git', ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], { cwd: root, encoding: 'utf8' });
  return worktreePath;
}

export async function worktreeHeadSha(worktreePath: string): Promise<string> {
  const { stdout } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' });
  return stdout.trim();
}

export async function removeDelegationWorktree(worktreePath: string, branch: string): Promise<void> {
  const { stdout } = await execFile('git', ['rev-parse', '--git-common-dir'], { cwd: worktreePath, encoding: 'utf8' });
  const gitCommonDir = path.resolve(worktreePath, stdout.trim());
  const repoRoot = path.dirname(gitCommonDir);
  await execFile('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot, encoding: 'utf8' });
  try {
    await execFile('git', ['branch', '-D', '--', branch], { cwd: repoRoot, encoding: 'utf8' });
  } catch (error) {
    if (!String((error as Error).message).includes('not found')) throw error;
  }
}

async function untrackedFiles(worktreePath: string): Promise<string[]> {
  const { stdout } = await execFile('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: worktreePath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return splitNullDelimited(stdout);
}

/** Files changed relative to `baseSha`: committed, uncommitted and untracked. */
export async function delegationChangedFiles(worktreePath: string, baseSha: string): Promise<string[]> {
  const { stdout } = await execFile('git', ['diff', '--name-only', '-z', baseSha, '--'], {
    cwd: worktreePath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set([...splitNullDelimited(stdout), ...(await untrackedFiles(worktreePath))])];
}

/** Diff of the worktree (committed, uncommitted and untracked changes) against `baseSha`. */
export async function delegationDiff(worktreePath: string, baseSha: string): Promise<string> {
  const { stdout } = await execFile('git', ['diff', '--binary', baseSha, '--'], {
    cwd: worktreePath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const untrackedDiffs: string[] = [];
  for (const file of await untrackedFiles(worktreePath)) {
    try {
      const { stdout: diff } = await execFile('git', ['diff', '--no-index', '--binary', '--', '/dev/null', file], {
        cwd: worktreePath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      });
      untrackedDiffs.push(diff);
    } catch (error) {
      // `git diff --no-index` exits 1 when the files differ; the diff is still on stdout.
      const diff = (error as { stdout?: string }).stdout;
      if (typeof diff === 'string') untrackedDiffs.push(diff);
    }
  }
  return [stdout, ...untrackedDiffs].filter(Boolean).join('\n');
}

function checkpointNamespace(key: string): { agent: string; conversationKey: string } {
  const [agent, conversationKey] = key.includes(':') ? key.split(':', 2) : ['claude', key];
  if (
    !isAgentType(agent) ||
    !conversationKey ||
    !/^[A-Za-z0-9._-]+$/.test(conversationKey) ||
    conversationKey === '.' || conversationKey === '..' || conversationKey.startsWith('-')
  ) {
    throw new Error('Invalid checkpoint key');
  }
  return { agent, conversationKey };
}

function splitNullDelimited(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

export interface SnapshotWorktree {
  /** Root of the new worktree. */
  worktreePath: string;
  /** Folder of the new worktree matching the source `cwd`. */
  cwd: string;
  /** Commit holding the starting state: HEAD plus uncommitted and untracked (not ignored) changes. */
  baseSha: string;
}

export class CheckpointStore {
  private ref(key: string, suffix: string | number): string {
    const { agent, conversationKey } = checkpointNamespace(key);
    const part = String(suffix);
    if (!/^[A-Za-z0-9._-]+$/.test(part) || part.startsWith('-')) throw new Error('Invalid checkpoint ref');
    return `refs/helm/checkpoints/${agent}/${conversationKey}/${part}`;
  }

  private async repoRoot(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  private async withIndex<T>(task: (index: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-checkpoint-index-'));
    const index = path.join(dir, 'index');
    try {
      return await task(index);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  private async git(
    cwd: string,
    index: string | undefined,
    args: string[],
    input?: string,
    trimOutput = true,
  ): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...AUTHOR_ENV };
    if (index) env.GIT_INDEX_FILE = index;
    const { stdout } = await execFile('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
    });
    return trimOutput ? stdout.trim() : stdout;
  }

  private async stageTree(cwd: string, index: string, verbatim = true): Promise<string> {
    try {
      const head = await this.git(cwd, index, ['rev-parse', '--verify', 'HEAD']);
      await this.git(cwd, index, ['read-tree', head]);
    } catch {
      await this.git(cwd, index, ['read-tree', '--empty']);
    }
    await this.git(cwd, index, [...(verbatim ? VERBATIM_CONFIG : []), 'add', '-A', '--', '.']);
    return this.git(cwd, index, ['write-tree']);
  }

  private async commitSnapshot(
    cwd: string,
    key: string,
    suffix: string | number,
    tree: string,
    label?: string,
    sequence?: number,
  ): Promise<{ commit: string; ref: string }> {
    const ref = this.ref(key, suffix);
    let parent: string | null = null;
    try {
      parent = await this.git(cwd, undefined, ['rev-parse', '--verify', 'HEAD']);
    } catch {
      // An unborn repository has no parent commit.
    }
    const message = [
      'tillr checkpoint',
      VERBATIM_MARKER,
      ...(sequence !== undefined ? [`seq: ${sequence}`] : []),
      ...(label ? [`label-base64: ${Buffer.from(label).toString('base64url')}`] : []),
    ].join('\n');
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message];
    const commit = await this.git(cwd, undefined, args);
    await this.git(cwd, undefined, ['update-ref', ref, commit, '0'.repeat(40)]);
    return { commit, ref };
  }

  /**
   * A worktree on a new branch starting from the current state of `cwd`, leaving its index and files
   * alone. Null outside a Git repository or before the first commit.
   */
  async createSnapshotWorktree(cwd: string, worktreePath: string, branch: string): Promise<SnapshotWorktree | null> {
    const root = await this.repoRoot(cwd);
    if (!root) return null;
    const head = await this.git(root, undefined, ['rev-parse', '--verify', 'HEAD']).catch(() => null);
    if (!head) return null;
    const prefix = await this.git(cwd, undefined, ['rev-parse', '--show-prefix']);
    const tree = await this.withIndex((index) => this.stageTree(root, index));
    const baseSha = await this.git(root, undefined, ['commit-tree', tree, '-p', head, '-m', 'tillr side agent snapshot']);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    await this.git(root, undefined, [...VERBATIM_CONFIG, 'worktree', 'add', '-b', branch, worktreePath, baseSha]);
    const childCwd = path.join(worktreePath, prefix);
    await fs.mkdir(childCwd, { recursive: true });
    return { worktreePath, cwd: childCwd, baseSha };
  }

  async snapshot(cwd: string, key: string, seq: number, label?: string, refSuffix?: string): Promise<Checkpoint | null> {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid checkpoint sequence');
    const root = await this.repoRoot(cwd);
    if (!root) return null;
    // The turn waits for this snapshot, so stage both trees at the same time.
    const [tree, normalizedTree] = await Promise.all([
      this.withIndex((index) => this.stageTree(root, index)),
      this.normalizedTree(root),
    ]);
    const { commit, ref } = await this.commitSnapshot(root, key, refSuffix ?? seq, tree, label, seq);
    const createdAt = await this.git(root, undefined, ['show', '-s', '--format=%cI', commit]);
    return { seq, createdAt, ...(label ? { label } : {}), filesChanged: await this.changedFromParent(root, commit, normalizedTree ?? tree), ref, tree, commit, verbatim: true };
  }

  /** Tree with the user's `core.autocrlf` applied, like the repository's own blobs; undefined when it is off. */
  private async normalizedTree(root: string): Promise<string | undefined> {
    const autocrlf = await this.git(root, undefined, ['config', '--get', 'core.autocrlf']).catch(() => 'false');
    return autocrlf === 'false' ? undefined : this.withIndex((index) => this.stageTree(root, index, false));
  }

  private async changedFromParent(cwd: string, commit: string, tree: string): Promise<string[]> {
    let parent: string;
    try {
      parent = await this.git(cwd, undefined, ['rev-parse', `${commit}^`]);
    } catch {
      parent = '';
    }
    const args = parent
      ? ['diff-tree', '--name-only', '-z', '-r', parent, tree]
      : ['ls-tree', '-r', '--name-only', '-z', commit];
    const output = await this.git(cwd, undefined, args, undefined, false);
    return splitNullDelimited(output);
  }

  async remove(cwd: string, key: string, seq: number): Promise<void> {
    const root = await this.repoRoot(cwd);
    if (!root) return;
    await this.git(root, undefined, ['update-ref', '-d', this.ref(key, seq)]).catch(() => undefined);
  }

  async changedFilesSinceTree(cwd: string, originalTree: string): Promise<string[]> {
    const root = await this.repoRoot(cwd);
    if (!root) return [];
    const currentTree = await this.withIndex((index) => this.stageTree(root, index));
    const output = await this.git(root, undefined, ['diff', '--name-only', '-z', originalTree, currentTree], undefined, false);
    return splitNullDelimited(output);
  }

  async dropIfUnchanged(cwd: string, key: string, seq: number, originalTree: string): Promise<void> {
    const root = await this.repoRoot(cwd);
    if (!root) return;
    const tree = await this.withIndex((index) => this.stageTree(root, index));
    if (tree === originalTree) {
      const ref = this.ref(key, seq);
      await this.git(root, undefined, ['update-ref', '-d', ref]).catch(() => undefined);
    }
  }

  async list(cwd: string, key: string): Promise<Checkpoint[]> {
    const root = await this.repoRoot(cwd);
    if (!root) return [];
    const { agent, conversationKey } = checkpointNamespace(key);
    const prefix = `refs/helm/checkpoints/${agent}/${conversationKey}/`;
    const format = '%(refname)%00%(objectname)%00%(tree)%00%(committerdate:iso-strict)%00%(contents)%00';
    const output = await this.git(
      root,
      undefined,
      ['for-each-ref', `--format=${format}`, prefix],
      undefined,
      false,
    );
    const fields = output.split('\0');
    const items: Checkpoint[] = [];
    for (let i = 0; i + 4 < fields.length; i += 5) {
      const ref = fields[i].replace(/^\n/, '');
      if (!ref || ref === '\n') continue;
      const commit = fields[i + 1];
      const tree = fields[i + 2];
      const createdAt = fields[i + 3];
      const body = fields[i + 4].replace(/\n$/, '');
      const suffix = ref.slice(prefix.length);
      const messageLines = body.split('\n');
      const seqLine = messageLines.find((entry) => entry.startsWith('seq: '));
      const seq = seqLine ? Number(seqLine.slice('seq: '.length)) : Number(suffix);
      if (!Number.isSafeInteger(seq) || seq < 0) continue;
      const labelLine = messageLines.find((entry) => entry.startsWith('label-base64: '));
      const label = labelLine ? Buffer.from(labelLine.slice('label-base64: '.length), 'base64url').toString() : undefined;
      const verbatim = messageLines.includes(VERBATIM_MARKER);
      items.push({ seq, createdAt: createdAt.trim(), ...(label ? { label } : {}), ref, tree, commit, ...(verbatim ? { verbatim } : {}) });
    }
    return items.sort((a, b) => a.seq - b.seq);
  }

  private async pruneEmptyParents(root: string, filename: string): Promise<void> {
    let directory = path.dirname(path.join(root, filename));
    while (directory !== root && directory.startsWith(`${root}${path.sep}`)) {
      try {
        await fs.rmdir(directory);
      } catch {
        break;
      }
      directory = path.dirname(directory);
    }
  }

  async restore(cwd: string, key: string, seq: number): Promise<RestoreResult | null> {
    const root = await this.repoRoot(cwd);
    if (!root) return null;
    const target = (await this.list(root, key))
      .filter((item) => item.seq === seq)
      .sort((a, b) => Number(b.ref.includes('/manual-')) - Number(a.ref.includes('/manual-')) || b.createdAt.localeCompare(a.createdAt))[0];
    if (!target) return null;

    const safetyName = `safety-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const currentTree = await this.withIndex((index) => this.stageTree(root, index));
    const safety = await this.commitSnapshot(root, key, safetyName, currentTree, 'Safety snapshot before rewind');
    const verbatim = target.verbatim ?? false;
    const comparableTree = verbatim ? currentTree : await this.withIndex((index) => this.stageTree(root, index, false));
    const changed = await this.git(root, undefined, ['diff', '--name-only', '-z', comparableTree, target.tree], undefined, false);
    const restoredFiles = await this.withIndex(async (index) => {
      await this.git(root, index, ['read-tree', target.commit]);
      const targetFiles = new Set(splitNullDelimited(await this.git(root, index, ['ls-files', '-z'], undefined, false)));
      const presentFiles = splitNullDelimited(
        await this.git(root, undefined, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], undefined, false),
      );
      for (const file of presentFiles) {
        if (targetFiles.has(file)) continue;
        await fs.rm(path.join(root, file), { force: true, recursive: true });
        await this.pruneEmptyParents(root, file);
      }
      for (const file of targetFiles) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      }
      await this.git(root, index, [...(verbatim ? VERBATIM_CONFIG : []), 'checkout-index', '--all', '--force']);
      return splitNullDelimited(changed);
    });
    return { restoredFiles, safetyRef: safety.ref };
  }
}
