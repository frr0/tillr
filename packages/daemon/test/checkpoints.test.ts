import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CheckpointStore } from '../src/checkpoints.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import type { StreamEventPayload } from '@tillr/shared';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { HarnessEventLog } from '../src/harnessLog.js';

const execFile = promisify(execFileCallback);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}

// Slow git process spawns on loaded Windows/macOS CI runners can exceed the default 5s timeout.
describe('CheckpointStore', { timeout: 15_000 }, () => {
  let templateRoot: string;
  let templateRepo: string;
  let root: string;
  let cwd: string;
  let store: CheckpointStore;

  beforeAll(async () => {
    templateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'helm-checkpoints-template-')));
    templateRepo = path.join(templateRoot, 'repo');
    await fs.mkdir(templateRepo);
    await git(templateRepo, 'init', '-q');
    await git(templateRepo, 'config', 'user.name', 'Test User');
    await git(templateRepo, 'config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(templateRepo, '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(templateRepo, 'base.txt'), 'base\n');
    await git(templateRepo, 'add', '.');
    await git(templateRepo, 'commit', '-qm', 'initial');
  });

  afterAll(async () => {
    await fs.rm(templateRoot, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'helm-checkpoints-')));
    cwd = path.join(root, 'repo');
    await fs.cp(templateRepo, cwd, { recursive: true });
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
    expect(await store.list(cwd, 'session-1')).toMatchObject([{ seq: 1, label: 'turn' }]);
    expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(await fs.readFile(path.join(cwd, '.git', 'index'))).toEqual(indexBefore);
    const files = await git(cwd, 'ls-tree', '-r', '--name-only', checkpoint!.commit);
    expect(files.split('\n')).toEqual(expect.arrayContaining(['base.txt', 'staged.txt', 'untracked.txt']));
    expect(files).not.toContain('ignored.txt');
    expect(await git(cwd, 'branch', '--format=%(refname)')).toBe(branchesBefore);
  });

  it('lists multiple refs with a single for-each-ref command', async () => {
    await store.snapshot(cwd, 'session-list', 1);
    await fs.writeFile(path.join(cwd, 'list.txt'), 'second\n');
    await store.snapshot(cwd, 'session-list', 2);
    type GitMethod = (cwd: string, index: string | undefined, args: string[], input?: string, trimOutput?: boolean) => Promise<string>;
    const internals = store as unknown as { git: GitMethod };
    const originalGit = internals.git.bind(store);
    const commands: string[][] = [];
    internals.git = async (directory, index, args, input, trimOutput) => {
      if (args[0] === 'for-each-ref') commands.push(args);
      return originalGit(directory, index, args, input, trimOutput);
    };
    expect((await store.list(cwd, 'session-list')).map((item) => item.seq)).toEqual([1, 2]);
    expect(commands).toHaveLength(1);
  });

  // Windows gap (#178): git worktree/path handling assumes POSIX paths
  it.skipIf(process.platform === 'win32')('handles git command output larger than the default exec buffer', { timeout: 30_000 }, async () => {
    const many = path.join(cwd, 'many');
    await fs.mkdir(many);
    for (let i = 0; i < 20_000; i++) {
      await fs.writeFile(path.join(many, `${String(i).padStart(5, '0')}-${'x'.repeat(80)}`), '');
    }
    const checkpoint = await store.snapshot(cwd, 'session-large', 1);
    expect(checkpoint?.filesChanged).toHaveLength(20_000);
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
      const prompt = `  ${'x'.repeat(250)}  `;
      manager.sendMessage(session.sessionId, prompt);
      await sentPrompt;
      await vi.waitFor(async () => {
        expect(await store.list(cwd, `claude:${session.sessionId}`)).toHaveLength(1);
      }, { timeout: 5000 });
      const checkpoints = await store.list(cwd, `claude:${session.sessionId}`);
      expect(checkpoints).toMatchObject([{ seq: 1, label: 'x'.repeat(200) }]);
      expect(await git(cwd, 'ls-tree', '-r', '--name-only', checkpoints[0].commit)).not.toContain('agent-change.txt');
      expect(await fs.readFile(path.join(cwd, 'agent-change.txt'), 'utf8')).toBe('created during turn\n');
    } finally {
      manager.shutdownAll();
    }
  });

  it('serializes re-attach lookup with asynchronous worktree creation', async () => {
    const process = {
      sendUserMessage() {}, cancel() {}, kill() {}, onEvent(_cb: (event: StreamEventPayload) => void) {}, onExit() {},
    } as AgentProcess;
    const adapter: AgentAdapter = { agent: 'claude', buildArgs: () => [], spawn: () => process };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { worktreesRoot: path.join(root, 'race-worktrees') },
    );
    try {
      const [first, second] = await Promise.all([
        manager.createSession({ agent: 'claude', cwd, conversationId: 'shared-conversation', worktree: true }),
        manager.createSession({ agent: 'claude', cwd, conversationId: 'shared-conversation', worktree: true }),
      ]);
      expect(first.sessionId).toBe(second.sessionId);
      expect(first.worktreePath).toBe(second.worktreePath);
      expect(await fs.readdir(path.join(root, 'race-worktrees'))).toHaveLength(1);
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
      await expect(manager.createCheckpoint(session.sessionId, 'x'.repeat(201))).rejects.toThrow('200 characters or fewer');
    } finally {
      manager.shutdownAll();
    }
  });

  // Windows gap (#178): git worktree/path handling assumes POSIX paths
  it.skipIf(process.platform === 'win32')('creates an optional session worktree and branch', async () => {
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
      expect(session.projectCwd).toBe(cwd);
      expect(session.cwd).toBe(session.worktreePath);
      expect(await git(cwd, 'show-ref', '--verify', `refs/heads/${session.worktreeBranch}`)).toMatch(/^[a-f0-9]{40} refs\/heads\//);
      expect(await git(session.worktreePath!, 'rev-parse', '--show-toplevel')).toBe(session.worktreePath);
    } finally {
      manager.shutdownAll();
    }
  });

  it('maps session checkpoints to harness seqs and forks the current branch across repeated rewinds', async () => {
    const log = new HarnessEventLog(path.join(root, 'events'));
    for (const text of ['historic-1', 'historic-2', 'historic-3']) {
      log.append('codex', 'chain-conv', 'chain-session', { type: 'text_delta', text });
    }
    await log.flush();
    const forkCalls: Parameters<HarnessEventLog['fork']>[] = [];
    const fork = log.fork.bind(log);
    log.fork = async (...args) => { forkCalls.push(args); await fork(...args); };

    const processes: Array<{ process: AgentProcess; sent: Promise<void> }> = [];
    const adapter: AgentAdapter = {
      agent: 'codex',
      buildArgs: () => [],
      spawn: () => {
        let emit: (event: StreamEventPayload) => void = () => {};
        let markSent!: () => void;
        const sent = new Promise<void>((resolve) => { markSent = resolve; });
        const process = {
          sendUserMessage(text: string) {
            void fs.writeFile(path.join(cwd, `turn-${text}`), `${text}\n`).then(() => {
              emit({ type: 'turn_complete', conversationId: 'chain-conv' });
              markSent();
            });
          },
          cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {},
        } as AgentProcess;
        processes.push({ process, sent });
        return process;
      },
    };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { checkpoints: store, harnessLog: log },
    );
    try {
      const session = await manager.createSession({ agent: 'codex', cwd, conversationId: 'chain-conv' });
      manager.sendMessage(session.sessionId, 'first');
      await processes[0].sent;
      await log.flush();
      const chainKey = 'codex:chain-session';
      expect(await store.list(cwd, chainKey)).toMatchObject([{ seq: 1 }]);

      const resumedManager = new SessionManager(
        { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
        { checkpoints: store, harnessLog: log },
      );
      try {
        const resumed = await resumedManager.createSession({ agent: 'codex', cwd, conversationId: 'chain-conv' });
        expect(await resumedManager.listCheckpoints(resumed.sessionId)).toMatchObject([{ seq: 1 }]);
      } finally {
        resumedManager.shutdownAll();
      }

      await manager.rewindSession(session.sessionId, 1);
      expect(forkCalls[0][1]).toBe('chain-conv');
      expect(forkCalls[0][2]).toBe(3);
      const firstForkId = forkCalls[0][3];
      await log.flush();

      manager.sendMessage(session.sessionId, 'second');
      await processes[1].sent;
      await log.flush();
      const secondForkEvents = await log.read('codex', firstForkId);
      const secondUser = secondForkEvents.find((entry) => entry.event.type === 'user_message' && entry.event.text === 'second')!;
      await manager.rewindSession(session.sessionId, 5);
      expect(forkCalls[1][1]).toBe(firstForkId);
      expect(forkCalls[1][2]).toBe(secondUser.seq - 1);
    } finally {
      manager.shutdownAll();
      await log.flush();
    }
  });

  function nativeHarness(eventsDir: string) {
    const log = new HarnessEventLog(path.join(root, eventsDir));
    const forkIds: string[] = [];
    const fork = log.fork.bind(log);
    log.fork = async (...args) => { forkIds.push(args[3]); await fork(...args); };
    const spawnOpts: SpawnOptions[] = [];
    const sent: Array<Promise<void>> = [];
    const adapter: AgentAdapter = {
      agent: 'native',
      buildArgs: () => [],
      spawn: (opts) => {
        spawnOpts.push(opts);
        let emit: (event: StreamEventPayload) => void = () => {};
        return {
          sendUserMessage(text: string) {
            let markSent!: () => void;
            sent.push(new Promise<void>((resolve) => { markSent = resolve; }));
            void fs.writeFile(path.join(cwd, `turn-${text}`), `${text}\n`).then(() => {
              emit({ type: 'session_started', conversationId: 'native-conv' });
              emit({ type: 'text_delta', text: `answer ${text}` });
              emit({ type: 'turn_complete', conversationId: 'native-conv' });
              markSent();
            });
          },
          cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {},
        } as AgentProcess;
      },
    };
    const managers: SessionManager[] = [];
    const make = () => {
      const m = new SessionManager(
        { claude: adapter, codex: adapter, agy: adapter, opencode: adapter, native: adapter },
        { checkpoints: store, harnessLog: log },
      );
      managers.push(m);
      return m;
    };
    const turn = async (m: SessionManager, id: string, text: string) => {
      const before = sent.length;
      m.sendMessage(id, text);
      await vi.waitFor(() => expect(sent.length).toBe(before + 1));
      await sent[before];
      await vi.waitFor(() => expect(m.getSupervisorContext(id).running).toBe(false));
      await log.flush();
    };
    const userSeq = async (logId: string, text: string) =>
      (await log.read('native', logId)).find((e) => e.event.type === 'user_message' && e.event.text === text)!.sessionSeq!;
    const dispose = async () => {
      for (const m of managers) m.shutdownAll();
      await log.flush();
    };
    return { log, forkIds, spawnOpts, make, turn, userSeq, dispose };
  }

  // Windows gap (#178): git worktree/path handling assumes POSIX paths
  it.skipIf(process.platform === 'win32')('keeps a native rewind fork and its checkpoints after a daemon restart', async () => {
    const { log, forkIds, spawnOpts, make, turn, userSeq, dispose } = nativeHarness('native-events');
    const manager = make();
    try {
      const session = await manager.createSession({ agent: 'native', cwd, conversationId: 'native-conv' });
      await turn(manager, session.sessionId, 'first');
      await turn(manager, session.sessionId, 'second');
      expect(await manager.rewindSession(session.sessionId, 1)).toMatchObject({ conversationRewound: true });
      await log.flush();
      await turn(manager, session.sessionId, 'third');
      await turn(manager, session.sessionId, 'third-b');
      await manager.rewindSession(session.sessionId, await userSeq(forkIds[0], 'third-b'));
      await log.flush();
      await turn(manager, session.sessionId, 'fourth');
      expect(forkIds).toHaveLength(2);
      const forkId = forkIds[1];
      expect(spawnOpts[spawnOpts.length - 1].historyConversationId).toBe(forkId);
      const forkEvents = await log.read('native', forkId);
      const maxSeq = forkEvents.reduce((max, e) => Math.max(max, e.sessionSeq ?? 0), 0);
      const chainKey = `native:${(await log.read('native', 'native-conv'))[0].sessionId}`;
      expect(chainKey).toBe(`native:${session.sessionId}`);
      const seqsBefore = (await manager.listCheckpoints(session.sessionId)).map((c) => c.seq);
      expect(seqsBefore.length).toBeGreaterThan(0);
      expect(seqsBefore).toEqual((await store.list(cwd, chainKey)).map((c) => c.seq));

      const restarted = make();
      const resumed = await restarted.createSession({ agent: 'native', cwd, conversationId: 'native-conv' });
      expect(resumed.latestSeq).toBeGreaterThanOrEqual(maxSeq);
      expect((await restarted.listCheckpoints(resumed.sessionId)).map((c) => c.seq)).toEqual(seqsBefore);
      await turn(restarted, resumed.sessionId, 'fifth');
      expect(spawnOpts[spawnOpts.length - 1].historyConversationId).toBe(forkId);
      const after = await log.read('native', forkId);
      expect(after.some((e) => e.event.type === 'user_message' && e.event.text === 'fifth')).toBe(true);
      expect((await log.read('native', 'native-conv')).some((e) => e.event.type === 'user_message' && e.event.text === 'fifth')).toBe(false);
    } finally {
      await dispose();
    }
  });

  it('keeps the original checkpoint chain when a resumed native session rewinds to turn 1', async () => {
    const { log, forkIds, make, turn, dispose } = nativeHarness('native-events-chain');
    const first = make();
    try {
      const s1 = await first.createSession({ agent: 'native', cwd });
      await turn(first, s1.sessionId, 'a');
      await turn(first, s1.sessionId, 'b');
      const chainKey = `native:${s1.sessionId}`;

      const second = make();
      const s2 = await second.createSession({ agent: 'native', cwd, conversationId: 'native-conv' });
      expect((await second.listCheckpoints(s2.sessionId)).length).toBeGreaterThan(0);
      expect(await second.rewindSession(s2.sessionId, 1)).toMatchObject({ conversationRewound: true });
      expect(await log.read('native', forkIds[0])).toMatchObject([{ event: { type: 'rewound' }, sessionId: s2.sessionId }]);
      await turn(second, s2.sessionId, 'c');

      const third = make();
      const s3 = await third.createSession({ agent: 'native', cwd, conversationId: 'native-conv' });
      const stored = (await store.list(cwd, chainKey)).map((c) => c.seq);
      expect(stored.length).toBeGreaterThan(0);
      expect((await third.listCheckpoints(s3.sessionId)).map((c) => c.seq)).toEqual(stored);
      expect(await store.list(cwd, `native:${s2.sessionId}`)).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('preserves events emitted while moving a forked harness log', async () => {
    const log = new HarnessEventLog(path.join(root, 'rehome-events'));
    log.append('claude', 'rewind-source', 'rehome-chain', { type: 'text_delta', text: 'source' });
    await log.flush();
    const forkCalls: Parameters<HarnessEventLog['fork']>[] = [];
    const originalFork = log.fork.bind(log);
    log.fork = async (...args) => { forkCalls.push(args); await originalFork(...args); };
    const processes: Array<{ emit(event: StreamEventPayload): void }> = [];
    const adapter: AgentAdapter = {
      agent: 'claude', buildArgs: () => [],
      spawn: () => {
        let emit: (event: StreamEventPayload) => void = () => {};
        const process = { sendUserMessage() {}, cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {} } as AgentProcess;
        processes.push({ emit: (event) => emit(event) });
        return process;
      },
    };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { harnessLog: log },
    );
    let releaseRehome!: () => void;
    let markRehomeStarted!: () => void;
    const rehomeGate = new Promise<void>((resolve) => { releaseRehome = resolve; });
    const rehomeStarted = new Promise<void>((resolve) => { markRehomeStarted = resolve; });
    try {
      const session = await manager.createSession({ agent: 'claude', cwd, conversationId: 'rewind-source' });
      await store.snapshot(cwd, 'claude:rehome-chain', 1);
      manager.sendMessage(session.sessionId, 'initial');
      processes[0].emit({ type: 'turn_complete', conversationId: 'rewind-source' });
      await log.flush();
      await manager.rewindSession(session.sessionId, 1);
      expect(forkCalls).toHaveLength(1);

      const realForkAfterRewind = log.fork.bind(log);
      log.fork = async (...args) => {
        await realForkAfterRewind(...args);
        if (args[3] === 'new-conversation') {
          markRehomeStarted();
          await rehomeGate;
        }
      };
      manager.sendMessage(session.sessionId, 'next');
      processes[1].emit({ type: 'session_started', sessionId: 'new-conversation', conversationId: 'new-conversation' });
      await rehomeStarted;
      processes[1].emit({ type: 'text_delta', text: 'while rehoming' });
      releaseRehome();

      await vi.waitFor(async () => {
        await log.flush();
        const destinationEvents = await log.read('claude', 'new-conversation');
        expect(destinationEvents.some((record) => record.event.type === 'text_delta' && record.event.text === 'while rehoming')).toBe(true);
      }, { timeout: 5000 });
    } finally {
      releaseRehome();
      manager.shutdownAll();
      await log.flush();
    }
  });

  it('does not rehome a Codex event log when session_started repeats its current id', async () => {
    const log = new HarnessEventLog(path.join(root, 'same-id-events'));
    log.append('codex', 'same-conv', 'same-chain', { type: 'text_delta', text: 'history' });
    await log.flush();
    const forkCalls: Parameters<HarnessEventLog['fork']>[] = [];
    const originalFork = log.fork.bind(log);
    log.fork = async (...args) => { forkCalls.push(args); await originalFork(...args); };
    const processes: Array<{ emit(event: StreamEventPayload): void }> = [];
    const adapter: AgentAdapter = {
      agent: 'codex', buildArgs: () => [],
      spawn: () => {
        let emit: (event: StreamEventPayload) => void = () => {};
        const process = { sendUserMessage() {}, cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {} } as AgentProcess;
        processes.push({ emit: (event) => emit(event) });
        return process;
      },
    };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { harnessLog: log },
    );
    try {
      const session = await manager.createSession({ agent: 'codex', cwd, conversationId: 'same-conv' });
      await store.snapshot(cwd, 'codex:same-chain', 1);
      manager.sendMessage(session.sessionId, 'initial');
      processes[0].emit({ type: 'turn_complete', conversationId: 'same-conv' });
      await log.flush();
      await manager.rewindSession(session.sessionId, 1);
      expect(forkCalls).toHaveLength(1);
      manager.sendMessage(session.sessionId, 'resume');
      const rehomeSpy = vi.spyOn(manager as unknown as { rehomeHarnessLog: (...args: unknown[]) => void }, 'rehomeHarnessLog');
      processes[1].emit({ type: 'session_started', sessionId: 'same-conv', conversationId: 'same-conv' });
      const activeRehome = (manager as unknown as { sessions: Map<string, { harnessRehome?: { done: Promise<void> } }> }).sessions.get(session.sessionId)?.harnessRehome;
      if (activeRehome) await activeRehome.done;
      await log.flush();
      expect(rehomeSpy).not.toHaveBeenCalled();
      expect(forkCalls).toHaveLength(1);
    } finally {
      manager.shutdownAll();
      await log.flush();
    }
  });

  it('restores manual checkpoints without rewinding a completed turn or its event log', async () => {
    const log = new HarnessEventLog(path.join(root, 'manual-events'));
    log.append('codex', 'manual-conv', 'manual-chain', { type: 'text_delta', text: 'history' });
    await log.flush();
    const forkCalls: Parameters<HarnessEventLog['fork']>[] = [];
    const originalFork = log.fork.bind(log);
    log.fork = async (...args) => { forkCalls.push(args); await originalFork(...args); };
    let emit: (event: StreamEventPayload) => void = () => {};
    const process = {
      sendUserMessage() {}, cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {},
    } as AgentProcess;
    const adapter: AgentAdapter = { agent: 'codex', buildArgs: () => [], spawn: () => process };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { harnessLog: log },
    );
    try {
      const session = await manager.createSession({ agent: 'codex', cwd, conversationId: 'manual-conv' });
      manager.sendMessage(session.sessionId, 'completed turn');
      emit({ type: 'turn_complete', conversationId: 'manual-conv' });
      await fs.writeFile(path.join(cwd, 'turn-output.txt'), 'post-turn state\n');
      const manual = await manager.createCheckpoint(session.sessionId, 'post-turn');
      expect(manual.seq).toBe(3);
      await fs.writeFile(path.join(cwd, 'turn-output.txt'), 'later state\n');
      const eventsBefore = await log.read('codex', 'manual-conv');

      const result = await manager.rewindSession(session.sessionId, manual.seq);

      expect(result).toMatchObject({ conversationRewound: false, prompt: '' });
      expect(await fs.readFile(path.join(cwd, 'turn-output.txt'), 'utf8')).toBe('post-turn state\n');
      expect(forkCalls).toEqual([]);
      expect(await log.read('codex', 'manual-conv')).toEqual(eventsBefore);
    } finally {
      manager.shutdownAll();
      await log.flush();
    }
  });

  it('rewinds Claude from transcript UUIDs, supports repeated rewinds, and preserves unknown conversations', async () => {
    const claudeProjectsDir = path.join(root, 'claude-projects');
    const projectDir = path.join(claudeProjectsDir, 'project');
    await fs.mkdir(projectDir, { recursive: true });
    const transcript = [
      { type: 'user', uuid: 'u1', message: { id: 'api-user-1', content: 'first prompt' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'api-assistant-1', content: 'answer' } },
      { type: 'user', uuid: 'tool-only', message: { id: 'api-tool', content: [{ type: 'tool_result', content: 'second prompt' }] } },
      { type: 'user', uuid: 'compact', isCompactSummary: true, message: { id: 'api-compact', content: 'second prompt' } },
      { type: 'assistant', uuid: 'a2', message: { id: 'api-assistant-2', content: 'answer' } },
      { type: 'user', uuid: 'u2', message: { id: 'api-user-2', content: [{ type: 'text', text: 'second prompt' }] } },
      { type: 'assistant', uuid: 'a3', message: { id: 'api-assistant-3', content: 'answer' } },
      { type: 'user', uuid: 'u3', message: { id: 'api-user-3', content: 'after rewind' } },
    ];
    await fs.writeFile(path.join(projectDir, 'claude-chain.jsonl'), transcript.map((line) => JSON.stringify(line)).join('\n'));
    const log = new HarnessEventLog(path.join(root, 'claude-events'));
    log.append('claude', 'claude-chain', 'claude-chain-session', { type: 'text_delta', text: 'history' });
    await log.flush();
    const spawned: SpawnOptions[] = [];
    const processes: Array<{ emit(event: StreamEventPayload): void }> = [];
    const adapter: AgentAdapter = {
      agent: 'claude',
      buildArgs: () => [],
      spawn: (options) => {
        spawned.push(options);
        let emit: (event: StreamEventPayload) => void = () => {};
        const process = {
          sendUserMessage() {},
          cancel() {}, kill() {}, onEvent(cb: (event: StreamEventPayload) => void) { emit = cb; }, onExit() {},
        } as AgentProcess;
        processes.push({ emit: (event) => emit(event) });
        return process;
      },
    };
    const manager = new SessionManager(
      { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
      { harnessLog: log, claudeProjectsDir },
    );
    try {
      const session = await manager.createSession({ agent: 'claude', cwd, conversationId: 'claude-chain' });
      const chainKey = 'claude:claude-chain-session';
      await store.snapshot(cwd, chainKey, 1);
      manager.sendMessage(session.sessionId, 'first prompt');
      processes[0].emit({ type: 'turn_complete', conversationId: 'claude-chain' });
      await fs.writeFile(path.join(cwd, 'turn-one.txt'), 'turn one\n');
      await store.snapshot(cwd, chainKey, 4);
      manager.sendMessage(session.sessionId, 'second prompt');
      processes[0].emit({ type: 'turn_complete', conversationId: 'claude-chain' });
      await log.flush();

      const resumedManager = new SessionManager(
        { claude: adapter, codex: adapter, agy: adapter, opencode: adapter },
        { harnessLog: log, claudeProjectsDir },
      );
      try {
        const resumed = await resumedManager.createSession({ agent: 'claude', cwd, conversationId: 'claude-chain' });
        expect(resumed.latestSeq).toBe(6);
        expect(await resumedManager.listCheckpoints(resumed.sessionId)).toMatchObject([{ seq: 1 }, { seq: 4 }]);
        expect(await resumedManager.rewindSession(resumed.sessionId, 4)).toMatchObject({
          prompt: 'second prompt',
          conversationRewound: true,
        });
        resumedManager.sendMessage(resumed.sessionId, 'continue resumed branch');
        expect(spawned[1]).toMatchObject({ resumeAtMessageId: 'a2', forkSession: true });
      } finally {
        resumedManager.shutdownAll();
      }

      const rewoundSecond = await manager.rewindSession(session.sessionId, 4);
      expect(rewoundSecond).toMatchObject({ prompt: 'second prompt', conversationRewound: true });
      manager.sendMessage(session.sessionId, 'after rewind');
      processes[2].emit({ type: 'turn_complete', conversationId: 'claude-chain' });
      expect(spawned[2]).toMatchObject({
        conversationId: 'claude-chain',
        resumeAtMessageId: 'a2',
        forkSession: true,
      });

      const rewoundFirst = await manager.rewindSession(session.sessionId, 1);
      expect(rewoundFirst).toMatchObject({ prompt: 'first prompt', conversationRewound: true });
      log.append('claude', 'unknown-conversation', 'unknown-chain', { type: 'user_message', text: 'older prompt' }, Date.now(), 1);
      log.append('claude', 'unknown-conversation', 'unknown-chain', { type: 'user_message', text: 'later prompt' }, Date.now(), 4);
      await log.flush();
      const unknown = await manager.createSession({ agent: 'claude', cwd, conversationId: 'unknown-conversation' });
      await store.snapshot(cwd, 'claude:unknown-chain', 4);
      const filesOnly = await manager.rewindSession(unknown.sessionId, 4);
      expect(filesOnly).toMatchObject({ conversationRewound: false, prompt: 'later prompt' });
      manager.sendMessage(unknown.sessionId, 'continue unknown conversation');
      expect(spawned[3].conversationId).toBe('unknown-conversation');
    } finally {
      manager.shutdownAll();
      await log.flush();
    }
  });

  // Windows gap (#178): git worktree/path handling assumes POSIX paths
  it.skipIf(process.platform === 'win32')('restores file-directory type changes and prunes empty directories', async () => {
    await fs.writeFile(path.join(cwd, 'swap'), 'file version\n');
    const fileCheckpoint = await store.snapshot(cwd, 'session-types', 1);
    await fs.rm(path.join(cwd, 'swap'));
    await fs.mkdir(path.join(cwd, 'swap'));
    await fs.writeFile(path.join(cwd, 'swap', 'child'), 'directory version\n');
    await store.restore(cwd, 'session-types', 1);
    expect(await fs.readFile(path.join(cwd, 'swap'), 'utf8')).toBe('file version\n');

    await fs.rm(path.join(cwd, 'swap'));
    await fs.mkdir(path.join(cwd, 'nested'));
    await fs.writeFile(path.join(cwd, 'nested', 'child'), 'nested target\n');
    await store.snapshot(cwd, 'session-types', 2);
    await fs.rm(path.join(cwd, 'nested'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'nested'), 'file instead\n');
    await fs.mkdir(path.join(cwd, 'obsolete', 'empty', 'deeper'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'obsolete', 'empty', 'deeper', 'remove-me'), 'later\n');
    await store.restore(cwd, 'session-types', 2);
    expect(await fs.readFile(path.join(cwd, 'nested', 'child'), 'utf8')).toBe('nested target\n');
    await expect(fs.stat(path.join(cwd, 'obsolete'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fileCheckpoint).not.toBeNull();
  });

  // Windows gap (#178): git worktree/path handling assumes POSIX paths
  it.skipIf(process.platform === 'win32')('preserves leading and trailing whitespace in checkpoint paths', async () => {
    const name = ' leading and trailing ';
    await fs.writeFile(path.join(cwd, name), 'saved\n');
    await store.snapshot(cwd, 'session-whitespace', 1);
    await fs.rm(path.join(cwd, name));
    const result = await store.restore(cwd, 'session-whitespace', 1);
    expect(result?.restoredFiles).toContain(name);
    expect(await fs.readFile(path.join(cwd, name), 'utf8')).toBe('saved\n');
  });

  it('restores exact line endings when core.autocrlf is enabled', async () => {
    await git(cwd, 'config', 'core.autocrlf', 'true');
    await fs.writeFile(path.join(cwd, 'crlf.txt'), 'one\r\ntwo\r\n');
    await git(cwd, 'add', 'crlf.txt');
    await git(cwd, 'commit', '-qm', 'crlf file');
    await fs.writeFile(path.join(cwd, 'lf.txt'), 'one\ntwo\n');

    const checkpoint = await store.snapshot(cwd, 'session-eol', 1);
    // Unmodified files must not show up as changed because of their line endings.
    expect(checkpoint!.filesChanged).toEqual(['lf.txt']);

    await fs.writeFile(path.join(cwd, 'lf.txt'), 'changed\n');
    const result = await store.restore(cwd, 'session-eol', 1);

    expect(result!.restoredFiles).toEqual(['lf.txt']);
    expect(await fs.readFile(path.join(cwd, 'lf.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(await fs.readFile(path.join(cwd, 'crlf.txt'), 'utf8')).toBe('one\r\ntwo\r\n');
  });

  it('keeps converting line endings for checkpoints taken before they were stored verbatim', async () => {
    await git(cwd, 'config', 'core.autocrlf', 'true');
    await fs.writeFile(path.join(cwd, 'crlf.txt'), 'one\r\n');
    await git(cwd, 'add', 'crlf.txt');
    const tree = await git(cwd, 'write-tree');
    const commit = await git(cwd, 'commit-tree', tree, '-p', 'HEAD', '-m', 'tillr checkpoint\nseq: 1');
    await git(cwd, 'update-ref', 'refs/helm/checkpoints/claude/session-old/1', commit);

    await fs.writeFile(path.join(cwd, 'later.txt'), 'later\r\n');
    const result = await store.restore(cwd, 'session-old', 1);

    expect(result!.restoredFiles).toEqual(['later.txt']);
    expect(await fs.readFile(path.join(cwd, 'crlf.txt'), 'utf8')).toBe('one\r\n');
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
