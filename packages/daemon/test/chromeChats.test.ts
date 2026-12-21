import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { StreamEventPayload } from '@shellgui/shared';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { ChromeChatStore } from '../src/chromeChats.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

class Proc implements AgentProcess {
  private cbs = new Set<(ev: StreamEventPayload) => void>();
  emit(ev: StreamEventPayload) {
    for (const cb of this.cbs) cb(ev);
  }
  sendUserMessage(): void {}
  cancel(): void {}
  kill(): void {}
  onEvent(cb: (ev: StreamEventPayload) => void): void {
    this.cbs.add(cb);
  }
  onExit(): void {}
}

class Adapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  spawnCalls: SpawnOptions[] = [];
  last: Proc | null = null;
  buildArgs(): string[] {
    return [];
  }
  spawn(opts: SpawnOptions): AgentProcess {
    this.spawnCalls.push(opts);
    this.last = new Proc();
    return this.last;
  }
}

describe('ChromeChatStore', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-chrome-'));
    file = path.join(dir, 'nested', 'chrome-chats.json');
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('persists, removes, and keeps only the latest 500', async () => {
    const store = new ChromeChatStore(file);
    expect(await store.has('a')).toBe(false);
    await Promise.all([store.set('a', true), store.set('b', true)]);
    expect(await new ChromeChatStore(file).has('a')).toBe(true);
    await store.set('a', false);
    expect(await store.has('a')).toBe(false);
    expect(await store.has('b')).toBe(true);
    for (let i = 0; i < 505; i++) await store.set(`c${i}`, true);
    expect(await store.has('c0')).toBe(false);
    expect(await store.has('c504')).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).chats).toHaveLength(500);
  });

  it('tolerates a corrupt file', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{oops');
    const store = new ChromeChatStore(file);
    expect(await store.has('a')).toBe(false);
    await store.set('a', true);
    expect(await store.has('a')).toBe(true);
  });
});

describe('SessionManager chrome persistence', () => {
  let dir: string;
  let file: string;
  const make = (adapter: Adapter, withStore = true) =>
    new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      withStore ? { chromeStore: new ChromeChatStore(file) } : {},
    );
  // Store writes are fire-and-forget: poll instead of relying on a fixed delay (flaky on slow CI).
  const chatsOnDisk = () =>
    fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw).chats as string[], () => null);
  const expectChats = (chats: string[]) =>
    vi.waitFor(async () => expect(await chatsOnDisk()).toEqual(chats), { timeout: 5000, interval: 20 });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-chrome-sm-'));
    file = path.join(dir, 'chrome-chats.json');
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('defaults to off and passes chrome to the adapter on new sessions', async () => {
    const adapter = new Adapter();
    const sm = make(adapter);
    const off = await sm.createSession({ agent: 'claude', cwd: dir });
    expect(off.chrome).toBe(false);
    const on = await sm.createSession({ agent: 'claude', cwd: dir, chrome: true });
    expect(on.chrome).toBe(true);
    sm.sendMessage(on.sessionId, 'hi');
    expect(adapter.spawnCalls.at(-1)?.chrome).toBe(true);
  });

  it('remembers chrome across manager instances and can turn it off', async () => {
    const adapter = new Adapter();
    const sm1 = make(adapter);
    const s = await sm1.createSession({ agent: 'claude', cwd: dir, chrome: true });
    sm1.sendMessage(s.sessionId, 'hi');
    for (let i = 0; i < 3; i++) adapter.last!.emit({ type: 'session_started', conversationId: 'conv-1' } as StreamEventPayload);
    await expectChats(['conv-1']);

    const sm2 = make(new Adapter());
    const resumed = await sm2.createSession({ agent: 'claude', cwd: dir, conversationId: 'conv-1' });
    expect(resumed.chrome).toBe(true);
    // Re-attaching keeps the live value.
    expect((await sm2.createSession({ agent: 'claude', cwd: dir, conversationId: 'conv-1' })).chrome).toBe(true);

    sm2.updateSession(resumed.sessionId, { chrome: false });
    await expectChats([]);
    const sm3 = make(new Adapter());
    expect((await sm3.createSession({ agent: 'claude', cwd: dir, conversationId: 'conv-1' })).chrome).toBe(false);
  });

  it('does not persist without a store and survives write failures', async () => {
    const adapter = new Adapter();
    const sm = make(adapter, false);
    const s = await sm.createSession({ agent: 'claude', cwd: dir, chrome: true, conversationId: 'x' });
    expect(s.chrome).toBe(true);
    await expect(fs.access(file)).rejects.toThrow();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = new SessionManager(
      { claude: adapter, agy: adapter, opencode: adapter, codex: adapter },
      { chromeStore: { has: async () => false, set: async () => { throw new Error('disk'); } } },
    );
    await bad.createSession({ agent: 'claude', cwd: dir, chrome: true, conversationId: 'y' });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 5000, interval: 20 });
    warn.mockRestore();
  });
});
