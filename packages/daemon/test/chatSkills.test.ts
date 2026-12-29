/** Per-chat skill selection (`disabledSkillIds`). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentType, ExtensionsResponse } from '@tillr/shared';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { CodexAdapter } from '../src/adapters/codexAdapter.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from '../src/adapters/types.js';
import { saveConfigAtomic, type DaemonConfig } from '../src/config.js';
import { spawnChildAgent } from '../src/delegation/childAgent.js';
import type { ChatRequest, ModelProvider } from '../src/native/modelProvider.js';
import { NativeAdapter } from '../src/native/nativeAdapter.js';
import { skillToolExecutor } from '../src/native/skillTool.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import { linkClaudeSkills } from '../src/sharedSkills.js';

const tmp: string[] = [];
function makeHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-chat-skills-')));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function skill(home: string, root: string, dirName: string, name = dirName): string {
  const folder = path.join(home, root, dirName);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n---\nBODY\n`);
  return folder;
}
const AGENTS = '.agents/skills';

const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]!);

function fakeAdapter(spawns: SpawnOptions[], kills: number[] = []): AgentAdapter {
  return {
    agent: 'claude',
    buildArgs: () => [],
    spawn: (opts) => {
      spawns.push(opts);
      const n = spawns.length;
      let exit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
      let event: Parameters<AgentProcess['onEvent']>[0] | undefined;
      return {
        sendUserMessage: () => queueMicrotask(() => event?.({ type: 'turn_complete' })),
        cancel: () => {},
        kill: () => {
          kills.push(n);
          exit?.(0, null);
        },
        onEvent: (cb) => (event = cb),
        onExit: (cb) => (exit = cb),
      };
    },
  };
}

describe('adapters', () => {
  it('turns own and shared skills off for claude without touching links or settings', () => {
    const home = makeHome();
    skill(home, AGENTS, 'shared-one');
    skill(home, '.claude/skills', 'own-dir', 'Own (skill)');
    skill(home, '.claude/skills', 'kept');
    linkClaudeSkills(home);
    const cwd = makeHome();
    skill(cwd, '.claude/skills', 'proj-dir', 'proj');
    const args = new ClaudeAdapter(undefined, home).buildArgs({
      cwd,
      chatDisabledSkillIds: ['shared-one', 'Own (skill)', 'proj'],
    });
    expect(settingsOf(args).skillOverrides).toEqual({
      'shared-one': 'off',
      'Own (skill)': 'off',
      'own-dir': 'off',
      proj: 'off',
      'proj-dir': 'off',
    });
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'shared-one'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('keeps linking shared skills a claude chat turned off, and unions with the global list', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'two');
    linkClaudeSkills(home);
    fs.rmSync(path.join(home, '.claude', 'skills', 'one'));
    const proc = new ClaudeAdapter(undefined, home).spawn({ cwd: home, binary: 'true', chatDisabledSkillIds: ['one'] });
    proc.kill();
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'one'))).toBe(true);
    const args = new ClaudeAdapter(undefined, home).buildArgs({
      cwd: home,
      disabledSkills: ['two'],
      chatDisabledSkillIds: ['one', 'two'],
    });
    expect(settingsOf(args).skillOverrides).toEqual({ one: 'off', two: 'off' });
  });

  it('emits one merged codex skills.config', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'two');
    skill(home, AGENTS, 'three');
    const args = new CodexAdapter(() => ({ HOME: home }), home).buildArgs({
      cwd: home,
      disabledSkills: ['one'],
      chatDisabledSkillIds: ['two', 'one'],
    });
    const configs = args.filter((a) => a.startsWith('skills.config='));
    expect(configs).toHaveLength(1);
    const entry = (n: string) => `{path=${JSON.stringify(path.join(home, '.agents', 'skills', n, 'SKILL.md'))},enabled=false}`;
    expect(configs[0]).toBe(`skills.config=[${entry('one')},${entry('two')}]`);
  });

  it('neither lists nor loads a chat-disabled skill in the native agent', async () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'two');
    const requests: ChatRequest[] = [];
    const provider: ModelProvider = {
      id: 'fake',
      async *stream(req) {
        requests.push(req);
        yield { type: 'done', stopReason: 'end' };
      },
    };
    const adapter = new NativeAdapter(
      () => ({ native: { billingMode: 'local' } }),
      () => ({ checkPolicy: () => 'allow', listToolSpecs: () => [] }) as never,
      () => provider,
      undefined,
      undefined,
      home,
    );
    const proc = adapter.spawn({
      cwd: home,
      chatDisabledSkillIds: ['one'],
      tillrMcp: { sessionId: 's', url: 'http://x', token: 't' },
    });
    proc.sendUserMessage('hi');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0));
    const spec = requests[0]!.tools!.find((t) => t.name === 'skill')!;
    expect(spec.description).toContain('two');
    expect(spec.description).not.toContain('- one');
    const tool = skillToolExecutor({ checkPolicy: () => 'allow' } as never, 's', home, ['one'])!;
    expect((await tool.call('skill', { name: 'one' }, {} as never)).isError).toBe(true);
    proc.kill();
  });
});

describe('sessions', () => {
  it('stores, restores, updates and clears the selection, respawning on change', async () => {
    const dir = makeHome();
    const spawns: SpawnOptions[] = [];
    const kills: number[] = [];
    const manager = new SessionManager({ claude: fakeAdapter(spawns, kills) } as never, { projectsRoot: dir, generalDir: dir });
    const created = await manager.createSession({
      agent: 'claude',
      cwd: dir,
      conversationId: 'c1',
      disabledSkillIds: ['a'],
    });
    const id = created.sessionId;
    expect(created.disabledSkillIds).toEqual(['a']);
    expect((await manager.createSession({ agent: 'claude', cwd: dir, conversationId: 'c1' })).disabledSkillIds).toEqual(['a']);

    const send = async () => {
      manager.sendMessage(id, 'hi');
      await new Promise((r) => setImmediate(r));
    };
    await send();
    expect(spawns[0]!.chatDisabledSkillIds).toEqual(['a']);
    expect(spawns[0]!.disabledSkills).toBeUndefined();
    expect(manager.getSessionPermissions(id, 'codex')?.chatDisabledSkillIds).toEqual(['a']);
    expect(manager.getSideParent(id)?.spawn.chatDisabledSkillIds).toEqual(['a']);

    // Absent and identical values change nothing.
    expect(manager.updateSession(id, {}).disabledSkillIds).toEqual(['a']);
    manager.updateSession(id, { disabledSkillIds: ['a'] });
    expect(kills).toEqual([]);

    expect(manager.updateSession(id, { disabledSkillIds: ['b'] }).disabledSkillIds).toEqual(['b']);
    expect(kills).toEqual([1]);
    await send();
    expect(spawns[1]!.chatDisabledSkillIds).toEqual(['b']);

    expect(manager.updateSession(id, { disabledSkillIds: null }).disabledSkillIds).toBeUndefined();
    await send();
    expect(spawns[2]!.chatDisabledSkillIds).toBeUndefined();
    manager.updateSession(id, { disabledSkillIds: ['c'] });
    expect(manager.updateSession(id, { disabledSkillIds: [] }).disabledSkillIds).toBeUndefined();
    expect((await manager.createSession({ agent: 'claude', cwd: dir, disabledSkillIds: [] })).disabledSkillIds).toBeUndefined();
    manager.shutdownAll();
  });

  it('hands the restriction to delegated children', () => {
    const spawns: SpawnOptions[] = [];
    spawnChildAgent({
      adapter: fakeAdapter(spawns),
      agent: 'codex',
      childSessionId: 'child',
      parentSessionId: 'p',
      cwd: '/x',
      parent: { safeMode: false, chatDisabledSkillIds: ['a'] },
    });
    expect(spawns[0]!.chatDisabledSkillIds).toEqual(['a']);
  });
});

describe('routes', () => {
  let home: string;
  let app: ReturnType<typeof buildServer>;
  const headers = { authorization: 'Bearer t' };

  beforeEach(async () => {
    home = makeHome();
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gemini'), "#!/bin/sh\necho 'agy-own [Enabled]'\n", { mode: 0o755 });
    vi.stubEnv('PATH', bin);
    const configPath = path.join(home, 'config.json');
    const config: DaemonConfig = { host: '127.0.0.1', port: 0, authToken: 't', projectsRoot: home };
    saveConfigAtomic(configPath, config);
    app = buildServer({
      config,
      configPath,
      sessionManager: new SessionManager({ claude: fakeAdapter([]) } as never, { projectsRoot: home, generalDir: home }),
      extensionsHomeDir: home,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  const get = async (url: string) => (await app.inject({ method: 'GET', url, headers })).json<ExtensionsResponse>();

  it('validates disabledSkillIds on create and update', async () => {
    const create = (disabledSkillIds: unknown) =>
      app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { agent: 'claude', cwd: home, disabledSkillIds } });
    for (const bad of ['a', [1], [''], ['  '], ['a\nb'], ['x'.repeat(2000)], null]) {
      const res = await create(bad);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid disabledSkillIds' });
    }
    // Every id the skills list can produce: free-form frontmatter names, plugin and conflict ids.
    const ids = ['plugin:skill', 'shared:one', "Bob's (skill), è!", '-dash'];
    const ok = await create(ids);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().disabledSkillIds).toEqual(ids);
    const url = `/api/sessions/${ok.json().sessionId}`;
    const patch = (payload: object) => app.inject({ method: 'PATCH', url, headers, payload });
    const bad = await patch({ disabledSkillIds: [1] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'Invalid disabledSkillIds' });
    expect((await patch({ disabledSkillIds: ['z'] })).json().disabledSkillIds).toEqual(['z']);
    expect((await patch({ disabledSkillIds: null })).json().disabledSkillIds).toBeUndefined();
  });

  it('reports how each agent can select skills', async () => {
    const expected: Record<AgentType, string> = {
      claude: 'each', opencode: 'each', codex: 'each', native: 'each', agy: 'all', copilot: 'all', kimi: 'none',
    };
    for (const [agent, mode] of Object.entries(expected)) {
      expect((await get(`/api/extensions?agent=${agent}`)).skillSelection).toBe(mode);
      expect((await get(`/api/extensions/catalog?agent=${agent}`)).skillSelection).toBe(mode);
    }
  });

  it.skipIf(process.platform === 'win32')('lists agy skills only with skills=1', async () => {
    skill(home, AGENTS, 'one');
    expect((await get('/api/extensions?agent=agy')).skills).toBeUndefined();
    expect((await get('/api/extensions?agent=agy&skills=1')).skills?.map((s) => s.id)).toEqual(['agy-own', 'one']);
    await get('/api/extensions?agent=claude&skills=1');
    expect(fs.existsSync(path.join(home, '.claude', 'skills'))).toBe(false);
  });
});
