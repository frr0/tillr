import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@tillr/shared';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { ModelResetStore } from '../src/modelReset.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

let tmp: string;
let home: string;
let cwd: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tillr-reset-')));
  home = path.join(tmp, 'home');
  cwd = path.join(tmp, 'project');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function writeSettings(dir: string, name: string, content: unknown): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
}

function modelArg(env: Record<string, string> = {}, opts: Partial<SpawnOptions> = {}): string | undefined {
  const args = new ClaudeAdapter(() => env, home).buildArgs({ cwd, conversationId: 'conv', modelReset: true, ...opts });
  const i = args.indexOf('--model');
  return i < 0 ? undefined : args[i + 1];
}

describe('claude args after a reset to the default model', () => {
  it('passes the literal default when nothing is configured', () => {
    expect(modelArg()).toBe('default');
  });

  it('passes no model without the flag or without a conversation', async () => {
    await writeSettings(path.join(home, '.claude'), 'settings.json', { model: 'opus' });
    expect(modelArg({}, { modelReset: undefined })).toBeUndefined();
    expect(modelArg({}, { conversationId: undefined })).toBeUndefined();
  });

  it('keeps an explicit model', () => {
    expect(modelArg({ ANTHROPIC_MODEL: 'haiku' }, { model: 'sonnet' })).toBe('sonnet');
  });

  it('resolves the configured default by precedence', async () => {
    const project = path.join(cwd, '.claude');
    await writeSettings(path.join(home, '.claude'), 'settings.json', { model: 'user' });
    expect(modelArg()).toBe('user');
    await writeSettings(project, 'settings.json', { model: 'project' });
    expect(modelArg()).toBe('project');
    await writeSettings(project, 'settings.local.json', { model: 'local' });
    expect(modelArg()).toBe('local');
    expect(modelArg({ ANTHROPIC_MODEL: 'env' })).toBe('env');
  });

  it('prefers ANTHROPIC_MODEL of the settings env block, then of the environment', async () => {
    const user = path.join(home, '.claude');
    await writeSettings(user, 'settings.json', { model: 'user' });
    expect(modelArg({ ANTHROPIC_MODEL: 'inherited' })).toBe('inherited');
    await writeSettings(user, 'settings.json', { model: 'user', env: { ANTHROPIC_MODEL: 'block' } });
    expect(modelArg({ ANTHROPIC_MODEL: 'inherited' })).toBe('block');
  });

  it('trims values before validating them', async () => {
    const user = path.join(home, '.claude');
    await writeSettings(user, 'settings.json', { model: ' sonnet ' });
    expect(modelArg()).toBe('sonnet');
    await writeSettings(user, 'settings.json', { model: ' -x' });
    expect(modelArg()).toBe('default');
  });

  it('reads the user settings from CLAUDE_CONFIG_DIR', async () => {
    const custom = path.join(tmp, 'config');
    await writeSettings(path.join(home, '.claude'), 'settings.json', { model: 'user' });
    await writeSettings(custom, 'settings.json', { model: 'custom' });
    expect(modelArg({ CLAUDE_CONFIG_DIR: custom })).toBe('custom');
  });

  it('skips invalid files and unusable values', async () => {
    const project = path.join(cwd, '.claude');
    await writeSettings(project, 'settings.local.json', '{not json');
    await writeSettings(project, 'settings.json', { model: '--dangerous' });
    await writeSettings(path.join(home, '.claude'), 'settings.json', { model: 'user' });
    expect(modelArg({ ANTHROPIC_MODEL: '-x' })).toBe('user');
    await writeSettings(path.join(home, '.claude'), 'settings.json', { model: 7 });
    expect(modelArg({ ANTHROPIC_MODEL: '' })).toBe('default');
    await writeSettings(path.join(home, '.claude'), 'settings.json', 'null');
    expect(modelArg()).toBe('default');
  });
});

class FakeProcess implements AgentProcess {
  killed = false;
  private eventCbs = new Set<(ev: StreamEventPayload) => void>();
  emit(ev: StreamEventPayload) {
    for (const cb of this.eventCbs) cb(ev);
  }
  sendUserMessage(): void {}
  cancel(): void {}
  kill(): void {
    this.killed = true;
  }
  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.eventCbs.add(cb);
  }
  onExit(): void {}
}

class FakeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  spawnCalls: SpawnOptions[] = [];
  lastProcess!: FakeProcess;
  buildArgs(): string[] {
    return [];
  }
  spawn(opts: SpawnOptions): AgentProcess {
    this.spawnCalls.push(opts);
    this.lastProcess = new FakeProcess();
    return this.lastProcess;
  }
}

describe('session manager model reset flag', () => {
  let adapter: FakeAdapter;
  let file: string;

  beforeEach(() => {
    adapter = new FakeAdapter();
    file = path.join(tmp, 'model-resets.json');
  });

  function manager() {
    const store = new ModelResetStore(file);
    const sm = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { projectsRoot: tmp, modelResetStore: store },
    );
    return { sm, store };
  }

  async function turn(sm: SessionManager, sessionId: string, conversationId = 'conv'): Promise<SpawnOptions> {
    sm.sendMessage(sessionId, 'hi');
    adapter.lastProcess.emit({ type: 'turn_complete', conversationId });
    return adapter.spawnCalls.at(-1)!;
  }

  it('flags a cleared model, applies it on the next turn and drops it on an explicit one', async () => {
    const { sm } = manager();
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd, model: 'opus' });
    expect((await turn(sm, sessionId)).modelReset).toBeUndefined();
    const first = adapter.lastProcess;

    sm.updateSession(sessionId, { model: null });
    expect(first.killed).toBe(true);
    expect(await turn(sm, sessionId)).toMatchObject({ modelReset: true, conversationId: 'conv' });

    sm.updateSession(sessionId, { model: 'sonnet' });
    const spawned = await turn(sm, sessionId);
    expect(spawned.model).toBe('sonnet');
    expect(spawned.modelReset).toBeUndefined();
  });

  it.each(['claude', 'opencode'] as const)('survives a daemon restart for %s', async (agent) => {
    const before = manager();
    const { sessionId } = await before.sm.createSession({ agent, cwd, conversationId: 'conv', model: 'a/b' });
    before.sm.updateSession(sessionId, { model: null });
    await before.store.has(agent, 'conv');

    const after = manager();
    const reopened = await after.sm.createSession({ agent, cwd, conversationId: 'conv' });
    expect((await turn(after.sm, reopened.sessionId)).modelReset).toBe(true);
  });

  it('forgets the flag when the conversation is reopened with an explicit model', async () => {
    const before = manager();
    const { sessionId } = await before.sm.createSession({ agent: 'claude', cwd, conversationId: 'conv', model: 'opus' });
    before.sm.updateSession(sessionId, { model: null });
    await before.store.has('claude', 'conv');

    const middle = manager();
    await middle.sm.createSession({ agent: 'claude', cwd, conversationId: 'conv', model: 'sonnet' });
    expect(await middle.store.has('claude', 'conv')).toBe(false);
  });

  it('follows the conversation when claude assigns a new id', async () => {
    const { sm, store } = manager();
    const { sessionId } = await sm.createSession({ agent: 'claude', cwd, conversationId: 'conv', model: 'opus' });
    sm.updateSession(sessionId, { model: null });
    await turn(sm, sessionId, 'forked');
    expect(await store.has('claude', 'forked')).toBe(true);
  });

  it('never flags chats without an explicit model or without a conversation', async () => {
    const { sm, store } = manager();
    const adopted = await sm.createSession({ agent: 'claude', cwd, conversationId: 'adopted' });
    sm.updateSession(adopted.sessionId, { model: null });
    expect((await turn(sm, adopted.sessionId, 'adopted')).modelReset).toBeUndefined();

    const fresh = await sm.createSession({ agent: 'claude', cwd, model: 'opus' });
    sm.updateSession(fresh.sessionId, { model: null });
    expect((await turn(sm, fresh.sessionId, 'new')).modelReset).toBeUndefined();
    expect(await store.has('claude', 'new')).toBe(false);
  });
});
