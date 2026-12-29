import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listAllConversations } from '../src/history/index.js';
import { NotificationStore } from '../src/notifications.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { WorktreeProjectStore } from '../src/worktreeProjects.js';

describe('WorktreeProjectStore', () => {
  let dir: string;
  let repo: string;
  let root: string;
  let file: string;
  let worktree: string;

  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-wt-')));
    repo = path.join(dir, 'projA');
    root = path.join(dir, 'worktrees');
    file = path.join(dir, 'config', 'worktree-projects.json');
    worktree = path.join(root, 'session-1');
    await fs.mkdir(repo);
    await fs.mkdir(root);
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init', '--allow-empty');
    git('worktree', 'add', '-q', '-b', 'b1', worktree);
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('keeps a recorded project after the worktree is deleted', async () => {
    const gone = path.join(root, 'gone');
    await new WorktreeProjectStore(root, file).record(gone, repo);
    const store = new WorktreeProjectStore(root, file);
    expect(await store.resolve(gone)).toBe(repo);
    expect(await store.resolve(path.join(gone, 'src'))).toBe(repo);
  });

  it('retries a mapping whose first write failed', async () => {
    const store = new WorktreeProjectStore(root, file);
    // Load first, so that only the write can fail.
    expect(await store.resolve(path.join(root, 'unknown'))).toBeUndefined();
    await fs.mkdir(`${file}.tmp`, { recursive: true });
    await expect(store.record(worktree, repo)).rejects.toThrow();
    await fs.rmdir(`${file}.tmp`);
    await store.record(worktree, repo);
    expect(await fs.readFile(file, 'utf8')).toContain(repo);
  });

  it('derives the project from .git and remembers it', async () => {
    expect(await new WorktreeProjectStore(root, file).resolve(worktree)).toBe(repo);
    await fs.rm(worktree, { recursive: true });
    expect(await new WorktreeProjectStore(root, file).resolve(worktree)).toBe(repo);
  });

  it('rejects a forged back-pointer and ignores folders outside the root', async () => {
    const forged = path.join(root, 'forged');
    await fs.mkdir(forged);
    await fs.copyFile(path.join(worktree, '.git'), path.join(forged, '.git'));
    const store = new WorktreeProjectStore(root, file);
    expect(await store.resolve(forged)).toBeUndefined();
    expect(await store.resolve(repo)).toBeUndefined();
    expect(await store.resolve(root)).toBeUndefined();
  });

  it('gives a session reopened in a worktree its project folder', async () => {
    const manager = new SessionManager({} as never, {
      worktreesRoot: root,
      worktreeProjects: new WorktreeProjectStore(root, file),
      projectsRoot: dir,
    });
    const session = await manager.createSession({ agent: 'claude', cwd: worktree });
    expect(session).toMatchObject({ cwd: worktree, projectCwd: repo });
  });

  it('adds projectCwd to listed worktree conversations and matches it in the filter', async () => {
    const claudeProjectsDir = path.join(dir, 'claude');
    for (const [id, cwd] of [['wt', worktree], ['plain', repo]]) {
      await fs.mkdir(path.join(claudeProjectsDir, id), { recursive: true });
      await fs.writeFile(
        path.join(claudeProjectsDir, id, `${id}.jsonl`),
        JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'hi' }, timestamp: new Date().toISOString() }) + '\n',
      );
    }
    const list = await listAllConversations({
      agent: 'claude',
      project: 'projA',
      claudeProjectsDir,
      worktreeProjects: new WorktreeProjectStore(root, file),
    });
    const byId = Object.fromEntries(list.map((c) => [c.id, c]));
    expect(byId.wt).toMatchObject({ cwd: worktree, projectCwd: repo });
    expect(byId.plain).toBeDefined();
    expect(byId.plain).not.toHaveProperty('projectCwd');
  });

  it('names notifications after the project, falling back to cwd', () => {
    const store = new NotificationStore();
    const base = { sessionId: 's', agent: 'claude' as const, cwd: worktree, preview: 'x', kind: 'error' as const };
    expect(store.push({ ...base, projectCwd: repo })).toMatchObject({ projectName: 'projA', cwd: worktree });
    expect(store.push(base).projectName).toBe('session-1');
  });
});
