import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CheckpointStore } from '../src/checkpoints.js';
import type { AgentAdapter, AgentProcess } from '../src/adapters/types.js';
import type { StreamEventPayload } from '@shellgui/shared';
import { SessionManager } from '../src/sessions/sessionManager.js';

const execFile = promisify(execFileCallback);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

describe('CheckpointStore', () => {
  let root: string;
  let cwd: string;
  let store: CheckpointStore;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-checkpoints-'));
    cwd = path.join(root, 'repo');
    await fs.mkdir(cwd);
    await git(cwd, 'init', '-q');
    await git(cwd, 'config', 'user.name', 'Test User');
    await git(cwd, 'config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(cwd, '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(cwd, 'base.txt'), 'base\n');
    await git(cwd, 'add', '.');
    await git(cwd, 'commit', '-qm', 'initial');
    store = new CheckpointStore();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('snapshots untracked non-ignored files without modifying the real index or HEAD', async () => {
    const head = await git(cwd, 'rev-parse', 'HEAD');
    const branchesBefore = await git(cwd, 'branch', '--format=%(refname)');
    await fs.writeFile(path.join(cwd, 'staged.txt'), 'staged\n');
    await git(cwd, 'add', 'staged.txt');
    const indexBefore = await fs.readFile(path.join(cwd, '.git', 'index'));
    await fs.writeFile(path.join(cwd, 'untracked.txt'), 'untracked\n');
    await fs.writeFile(path.join(cwd, 'ignored.txt'), 'ignored\n');

    const checkpoint = await store.snapshot(cwd, 'session-1', 1, 'turn');

    expect(checkpoint).toMatchObject({ seq: 1, label: 'turn' });
    expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(cwd, '.git', 'index'))).toEqual(indexBefore);
    const files = await git(cwd, 'ls-tree', '-r', '--name-only', checkpoint!.commit);
    expect(files.split('\n')).toEqual(expect.arrayContaining(['base.txt', 'staged.txt', 'untracked.txt']));
    expect(files).not.toContain('ignored.txt');
    expect(await git(cwd, 'branch', '--format=%(refname)')).toBe(branchesBefore);
  });

  it('returns null outside git and drops a checkpoint when no files changed', async () => {
    expect(await store.snapshot(root, 'session-1', 1)).toBeNull();
    const initial = await store.snapshot(cwd, 'session-1', 2);
    await store.dropIfUnchanged(cwd, 'session-1', 2, initial!.tree);
    expect(await store.list(cwd, 'session-1')).toEqual([]);
  });

  it('takes the turn snapshot before forwarding the prompt to the agent', async () => {
    let emit: (event: StreamEventPayload) => void = () => {};
    let sent!: () => void;
    const sentPrompt = new Promise<void>((resolve) => { sent = resolve; });
    const process = {
      sendUserMessage() {
        void fs.writeFile(path.join(cwd, 'agent-change.txt'), 'created during turn\n').then(() => {
          emit({ type: 'turn_complete' });
          sent();
        });
      },
      cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {},
    } as AgentProcess;
    const adapter: AgentAdapter = { agent: 'claude', buildArgs: () => [], spawn: () => process };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { checkpoints: store },
    );
    try {
      const session = await manager.createSession({ agent: 'claude', cwd });
      manager.sendMessage(session.sessionId, 'edit a file');
      await sentPrompt;
      for (let i = 0; i < 50 && (await store.list(cwd, `claude:${session.sessionId}`)).length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const checkpoints = await store.list(cwd, `claude:${session.sessionId}`);
      expect(checkpoints).toMatchObject([{ seq: 1 }]);
      expect(await git(cwd, 'ls-tree', '-r', '--name-only', checkpoints[0].commit)).not.toContain('agent-change.txt');
      expect(await fs.readFile(path.join(cwd, 'agent-change.txt'), 'utf8')).toBe('created during turn\n');
    } finally {
      manager.shutdownAll();
    }
  });

  it('reports a clear error for a manual checkpoint outside a Git repository', async () => {
    const process = {
      sendUserMessage() {}, cancel() {}, kill() {}, onEvent(_cb: (event: StreamEventPayload) => void) {}, onExit() {},
    } as AgentProcess;
    const adapter: AgentAdapter = { agent: 'claude', buildArgs: () => [], spawn: () => process };
    const manager = new SessionManager({ claude: adapter, codex: adapter, agy: adapter, opencode: adapter });
    try {
      const session = await manager.createSession({ agent: 'claude', cwd: root });
      await expect(manager.createCheckpoint(session.sessionId, 'manual')).rejects.toThrow('Checkpoint requires a Git repository');
    } finally {
      manager.shutdownAll();
    }
  });

  it('creates an optional session worktree and branch', async () => {
    const process = {
      sendUserMessage() {}, cancel() {}, kill() {}, onEvent(_cb: (event: StreamEventPayload) => void) {}, onExit() {},
    } as AgentProcess;
    const adapter: AgentAdapter = { agent: 'claude', buildArgs: () => [], spawn: () => process };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { worktreesRoot: path.join(root, 'worktrees') },
    );
    try {
      const session = await manager.createSession({ agent: 'claude', cwd, worktree: true });
      expect(session.worktreePath).toBe(path.join(root, 'worktrees', session.sessionId));
      expect(session.worktreeBranch).toBe(`helm/${session.sessionId}`);
      expect(await git(cwd, 'show-ref', '--verify', `refs/heads/${session.worktreeBranch}`)).toMatch(/^[a-f0-9]{40} refs\/heads\//);
      expect(await git(session.worktreePath!, 'rev-parse', '--show-toplevel')).toBe(session.worktreePath);
    } finally {
      manager.shutdownAll();
    }
  });

  it('restores a checkpoint, removes later files, and creates a safety ref', async () => {
    await fs.writeFile(path.join(cwd, 'first.txt'), 'first\n');
    const checkpoint = await store.snapshot(cwd, 'session-1', 1);
    await fs.writeFile(path.join(cwd, 'first.txt'), 'changed\n');
    await fs.writeFile(path.join(cwd, 'later.txt'), 'later\n');
    await fs.writeFile(path.join(cwd, 'ignored.txt'), 'ignored\n');

    const result = await store.restore(cwd, 'session-1', 1);

    expect(result.restoredFiles).toContain('first.txt');
    expect(result.restoredFiles).toContain('later.txt');
    expect(result.safetyRef).toMatch(/^refs\/helm\/checkpoints\/claude\/session-1\/safety-/);
    expect(await fs.readFile(path.join(cwd, 'first.txt'), 'utf8')).toBe('first\n');
    await expect(fs.stat(path.join(cwd, 'later.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(cwd, 'ignored.txt'), 'utf8')).toBe('ignored\n');
    expect(await git(cwd, 'rev-parse', checkpoint!.commit)).toBe(checkpoint!.commit);
  });
});
