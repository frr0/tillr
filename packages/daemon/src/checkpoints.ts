import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFile = promisify(execFileCallback);
const AUTHOR_ENV = {
  GIT_AUTHOR_NAME: 'Helm',
  GIT_AUTHOR_EMAIL: 'helm@localhost',
  GIT_COMMITTER_NAME: 'Helm',
  GIT_COMMITTER_EMAIL: 'helm@localhost',
};

export interface Checkpoint {
  seq: number;
  createdAt: string;
  label?: string;
  filesChanged: string[];
  ref: string;
  tree: string;
  commit: string;
}

export interface RestoreResult {
  restoredFiles: string[];
  safetyRef: string;
}

export async function createSessionWorktree(cwd: string, worktreePath: string, branch: string): Promise<string | null> {
  let root: string;
  try {
    const { stdout } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
    root = stdout.trim();
  } catch {
    return null;
  }
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await execFile('git', ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], { cwd: root, encoding: 'utf8' });
  return worktreePath;
}

function checkpointNamespace(key: string): { agent: string; conversationKey: string } {
  const [agent, conversationKey] = key.includes(':') ? key.split(':', 2) : ['claude', key];
  if (
    !['agy', 'claude', 'codex', 'opencode'].includes(agent) ||
    !conversationKey ||
    !/^[A-Za-z0-9._-]+$/.test(conversationKey) ||
    conversationKey === '.' || conversationKey === '..' || conversationKey.startsWith('-')
  ) {
    throw new Error('Invalid checkpoint key');
  }
  return { agent, conversationKey };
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

  private async withIndex<T>(cwd: string, task: (index: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-checkpoint-index-'));
    const index = path.join(dir, 'index');
    try {
      return await task(index);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  private async git(cwd: string, index: string | undefined, args: string[], input?: string): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...AUTHOR_ENV };
    if (index) env.GIT_INDEX_FILE = index;
    const { stdout } = await execFile('git', args, { cwd, env, encoding: 'utf8', ...(input !== undefined ? { input } : {}) });
    return stdout.trim();
  }

  private async stageTree(cwd: string, index: string): Promise<string> {
    let head: string | null = null;
    try {
      head = await this.git(cwd, index, ['rev-parse', '--verify', 'HEAD']);
      await this.git(cwd, index, ['read-tree', head]);
    } catch {
      await this.git(cwd, index, ['read-tree', '--empty']);
    }
    await this.git(cwd, index, ['add', '-A', '--', '.']);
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
      'Helm checkpoint',
      ...(sequence !== undefined ? [`seq: ${sequence}`] : []),
      ...(label ? [`label-base64: ${Buffer.from(label).toString('base64url')}`] : []),
    ].join('\n');
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message];
    const commit = await this.git(cwd, undefined, args);
    await this.git(cwd, undefined, ['update-ref', ref, commit, '0'.repeat(40)]);
    return { commit, ref };
  }

  async snapshot(cwd: string, key: string, seq: number, label?: string, refSuffix?: string): Promise<Checkpoint | null> {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid checkpoint sequence');
    const root = await this.repoRoot(cwd);
    if (!root) return null;
    const tree = await this.withIndex(root, (index) => this.stageTree(root, index));
    const { commit, ref } = await this.commitSnapshot(root, key, refSuffix ?? seq, tree, label, seq);
    const createdAt = await this.git(root, undefined, ['show', '-s', '--format=%cI', commit]);
    return { seq, createdAt, ...(label ? { label } : {}), filesChanged: await this.changedFromParent(root, commit), ref, tree, commit };
  }

  private async changedFromParent(cwd: string, commit: string): Promise<string[]> {
    let parent: string;
    try {
      parent = await this.git(cwd, undefined, ['rev-parse', `${commit}^`]);
    } catch {
      parent = '';
    }
    const args = parent
      ? ['diff-tree', '--no-commit-id', '--name-only', '-r', parent, commit]
      : ['ls-tree', '-r', '--name-only', commit];
    const output = await this.git(cwd, undefined, args);
    return output ? output.split('\n').filter(Boolean) : [];
  }

  async dropIfUnchanged(cwd: string, key: string, seq: number, originalTree: string): Promise<void> {
    const root = await this.repoRoot(cwd);
    if (!root) return;
    const tree = await this.withIndex(root, (index) => this.stageTree(root, index));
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
    const output = await this.git(root, undefined, [
      'for-each-ref', '--format=%(refname)%00%(objectname)', `${prefix}`,
    ]);
    const items: Checkpoint[] = [];
    for (const line of output.split('\n')) {
      if (!line) continue;
      const [ref, commit] = line.split('\0');
      const suffix = ref.slice(prefix.length);
      const format = await this.git(root, undefined, ['show', '-s', '--format=%cI%n%B', commit]);
      const [createdAt, ...messageLines] = format.split('\n');
      const seqLine = messageLines.find((entry) => entry.startsWith('seq: '));
      const seq = seqLine ? Number(seqLine.slice('seq: '.length)) : Number(suffix);
      if (!Number.isSafeInteger(seq) || seq < 0) continue;
      const labelLine = messageLines.find((entry) => entry.startsWith('label-base64: '));
      const label = labelLine ? Buffer.from(labelLine.slice('label-base64: '.length), 'base64url').toString() : undefined;
      const tree = await this.git(root, undefined, ['show', '-s', '--format=%T', commit]);
      items.push({
        seq,
        createdAt,
        ...(label ? { label } : {}),
        filesChanged: await this.changedFromParent(root, commit),
        ref,
        tree,
        commit,
      });
    }
    return items.sort((a, b) => a.seq - b.seq);
  }

  async restore(cwd: string, key: string, seq: number): Promise<RestoreResult | null> {
    const root = await this.repoRoot(cwd);
    if (!root) return null;
    const target = (await this.list(root, key))
      .filter((item) => item.seq === seq)
      .sort((a, b) => Number(b.ref.includes('/manual-')) - Number(a.ref.includes('/manual-')) || b.createdAt.localeCompare(a.createdAt))[0];
    if (!target) return null;

    const safetyName = `safety-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const currentTree = await this.withIndex(root, (index) => this.stageTree(root, index));
    const safety = await this.commitSnapshot(root, key, safetyName, currentTree, 'Safety snapshot before rewind');
    const changed = await this.git(root, undefined, ['diff', '--name-only', currentTree, target.tree]);
    const stagedIndex = await this.withIndex(root, async (index) => {
      await this.git(root, index, ['read-tree', target.commit]);
      const targetFiles = new Set((await this.git(root, index, ['ls-files', '-z'])).split('\0').filter(Boolean));
      const presentFiles = (await this.git(root, undefined, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))
        .split('\0').filter(Boolean);
      for (const file of presentFiles) {
        if (!targetFiles.has(file)) await fs.rm(path.join(root, file), { force: true, recursive: true });
      }
      await this.git(root, index, ['checkout-index', '--all', '--force']);
      return changed ? changed.split('\n').filter(Boolean) : [];
    });
    return { restoredFiles: stagedIndex, safetyRef: safety.ref };
  }
}
