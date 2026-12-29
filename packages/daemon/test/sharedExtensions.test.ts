import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentType, ExtensionItem, SharedExtensionsResponse } from '@tillr/shared';
import { BrowserBridge } from '../src/browserBridge.js';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { CodexAdapter } from '../src/adapters/codexAdapter.js';
import { buildDisabledRules, buildOpencodeRules, wantsRestrictions } from '../src/adapters/opencodePermissions.js';
import { loadOrCreateConfig, saveConfigAtomic, type DaemonConfig } from '../src/config.js';
import {
  codexNativeMcpIds,
  disabledManagedMcpIds,
  redactManagedMcp,
  resolveManagedMcp,
  validateManagedMcp,
  type ManagedMcpConfig,
} from '../src/managedMcp.js';
import { skillToolExecutor } from '../src/native/skillTool.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import type { SpawnOptions } from '../src/adapters/types.js';
import { createSharedSkill, deniableSkillNames, discoverSharedSkills, linkClaudeSkills } from '../src/sharedSkills.js';

const config: ManagedMcpConfig = {
  common: {
    docs: { type: 'http', url: 'https://u:pw@example.com/mcp?key=SECRET', headers: { A: 'SECRET' }, autoAllow: true },
    pw: { type: 'stdio', command: 'npx', args: ['pw'], env: { T: 'SECRET' } },
  },
  engines: { codex: { only: { type: 'stdio', command: 'x' } } },
};

const tmp: string[] = [];
function makeHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-shared-ext-')));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function skill(home: string, root: string, name: string): string {
  const folder = path.join(home, root, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n---\nBODY\n`);
  return folder;
}
const AGENTS = '.agents/skills';

describe('managed MCP enabled state', () => {
  it('stores only enabled:false and keeps it when the field is missing', () => {
    const put = (body: unknown, prev?: ManagedMcpConfig) => {
      const res = validateManagedMcp(body, prev);
      if (!res.ok) throw new Error(res.error);
      return res.value!;
    };
    const entry = { type: 'stdio', command: 'x' };
    const off = put({ common: { a: { ...entry, enabled: false } } });
    expect(off.common!.a!.enabled).toBe(false);
    expect(put({ common: { a: entry } }, off).common!.a!.enabled).toBe(false);
    expect(put({ engines: { claude: { a: entry } } }, off).engines!.claude!.a!.enabled).toBe(false);
    expect(put({ common: { a: { ...entry, enabled: true } } }, off).common!.a).toEqual(entry);
    expect(validateManagedMcp({ common: { a: { ...entry, enabled: 'no' } } }).ok).toBe(false);
    expect(redactManagedMcp(off).common!.a!.enabled).toBe(false);
  });

  it('never resolves a disabled server, not even when selected', () => {
    const off: ManagedMcpConfig = { common: { a: { type: 'stdio', command: 'x', enabled: false } } };
    expect(resolveManagedMcp(off, 'claude')).toEqual({});
    expect(resolveManagedMcp(off, 'claude', ['a'])).toEqual({});
    expect(disabledManagedMcpIds(off, 'claude')).toEqual(['a']);
  });

  it.each([
    ['all disabled', undefined, {}, ['a', 'b']],
    ['all disabled with a selection', ['a'], {}, ['a', 'b']],
  ])('passes an empty set when %s', async (_label, enabledMcps, expected, disabled) => {
    const off = { type: 'stdio' as const, command: 'x', enabled: false, autoAllow: true };
    let seen: SpawnOptions | undefined;
    const adapter = {
      spawn: (opts: SpawnOptions) => {
        seen = opts;
        return { sendUserMessage() {}, cancel() {}, kill() {}, onEvent() {}, onExit() {}, getConversationId: () => undefined };
      },
    };
    const dir = makeHome();
    const manager = new SessionManager({ claude: adapter } as never, {
      projectsRoot: dir,
      generalDir: dir,
      managedMcp: () => ({ common: { a: off, b: off } }),
      disabledSharedSkills: () => ['s'],
    });
    const s = await manager.createSession({ agent: 'claude', cwd: dir, enabledMcps });
    manager.sendMessage(s.sessionId, 'hi');
    expect(seen?.managedMcp).toEqual(expected);
    expect(seen?.disabledMcps).toEqual(disabled);
    expect(seen?.disabledSkills).toEqual(['s']);
    expect(seen?.permissionPolicy?.rules?.map((r) => r.tool) ?? []).not.toContain('mcp__a__*');
    manager.shutdownAll();
  });

  it('keeps claude strict for an empty set without a tillr MCP session', () => {
    expect(new ClaudeAdapter().buildArgs({ cwd: '/x', managedMcp: {} })).toContain('--strict-mcp-config');
  });
});

describe('engine switches', () => {
  it('turns linked shared skills off for claude without touching own ones', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'own');
    skill(home, '.claude/skills', 'own');
    linkClaudeSkills(home);
    const args = new ClaudeAdapter(undefined, home).buildArgs({ cwd: '/x', disabledSkills: ['one', 'own'] });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(settings.skillOverrides).toEqual({ one: 'off' });
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'one'))).toBe(true);
  });

  it('does not link a disabled skill', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    linkClaudeSkills(home, process.platform, ['one']);
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'one'))).toBe(false);
  });

  it('passes codex overrides only for native servers and disabled skills', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[mcp_servers.pw]\ncommand = "x"\n');
    const args = new CodexAdapter(() => ({ HOME: home }), home).buildArgs({
      cwd: home,
      disabledMcps: ['pw', 'docs'],
      disabledSkills: ['one'],
    });
    expect(args).toContain('mcp_servers.pw.enabled=false');
    expect(args.join(' ')).not.toContain('mcp_servers.docs');
    const file = path.join(home, '.agents', 'skills', 'one', 'SKILL.md');
    expect(args).toContain(`skills.config=[{path=${JSON.stringify(file)},enabled=false}]`);
  });

  it('reads codex server ids from every TOML form', () => {
    const home = makeHome();
    fs.writeFileSync(
      path.join(home, 'config.toml'),
      '[mcp_servers.a.env]\nX="1"\n[mcp_servers."b"]\n[mcp_servers]\nc = { command = "x" }\n[other]\nd = 1\n',
    );
    expect([...codexNativeMcpIds(home)].sort()).toEqual(['a', 'b', 'c']);
  });

  it('denies disabled items in opencode without allowing prefix neighbours back', () => {
    expect(wantsRestrictions({ disabledMcps: ['a'] })).toBe(true);
    expect(wantsRestrictions({ disabledSkills: ['s'] })).toBe(true);
    expect(buildDisabledRules({ disabledMcps: ['a'], disabledSkills: ['s'] }, ['a', 'a_b', 'c'])).toEqual([
      { action: 'skill', resource: 's', effect: 'deny' },
      { action: 'a_*', resource: '*', effect: 'deny' },
    ]);
    expect(buildOpencodeRules({ serverNames: [] })).toEqual([]);
  });

  it('does not deny an own opencode skill by name', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'two');
    skill(home, '.config/opencode/skills', 'two');
    expect(deniableSkillNames('opencode', ['one', 'two'], home)).toEqual(['one']);
  });

  it('neither lists nor loads a disabled skill in the native agent', () => {
    const home = makeHome();
    skill(home, AGENTS, 'one');
    expect(skillToolExecutor({} as never, 's', home, ['one'])).toBeUndefined();
  });

  it('reports browser connectivity', () => {
    const bridge = new BrowserBridge();
    expect(bridge.hasClient()).toBe(false);
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send() {}, close() {} });
    bridge.bind({
      granted: () => true, mayCall: () => true, grantedSessions: () => [], running: () => false,
      forwarded() {}, changed() {}, stop() {},
    });
    bridge.attachLink(socket, 'chrome-0001', false);
    expect(bridge.hasClient()).toBe(true);
    bridge.close();
  });
});

describe('createSharedSkill', () => {
  const ok = { name: 'my-skill', description: 'Say "hi": # \\ done', instructions: '# Body' };

  it('writes a skill whose frontmatter round-trips', () => {
    const home = makeHome();
    createSharedSkill(ok, home);
    expect(discoverSharedSkills(home)).toMatchObject([{ name: 'my-skill', description: ok.description }]);
  });

  it('rejects bad input and never overwrites', () => {
    const home = makeHome();
    for (const bad of [
      { ...ok, name: '../x' },
      { ...ok, name: 'A' },
      { ...ok, name: 'a'.repeat(65) },
      { ...ok, description: 'a\nb' },
      { ...ok, description: ' ' },
      { ...ok, instructions: '' },
      { ...ok, instructions: 'x'.repeat(200_000) },
    ]) {
      expect(() => createSharedSkill(bad, home)).toThrow(expect.objectContaining({ status: 400 }));
    }
    fs.mkdirSync(path.join(home, AGENTS, 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(home, AGENTS, 'my-skill', 'keep'), 'x');
    expect(() => createSharedSkill(ok, home)).toThrow(expect.objectContaining({ status: 409 }));
    expect(fs.readdirSync(path.join(home, AGENTS, 'my-skill'))).toEqual(['keep']);
    const other = skill(home, AGENTS, 'folder');
    fs.writeFileSync(path.join(other, 'SKILL.md'), '---\nname: taken\n---\n');
    expect(() => createSharedSkill({ ...ok, name: 'taken' }, home)).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe('routes', () => {
  let home: string;
  let daemonConfig: DaemonConfig;
  let configPath: string;
  let app: ReturnType<typeof buildServer>;
  const headers = { authorization: 'Bearer t' };

  beforeEach(async () => {
    home = makeHome();
    configPath = path.join(home, 'config.json');
    daemonConfig = { host: '127.0.0.1', port: 0, authToken: 't', projectsRoot: home, mcpServers: structuredClone(config) };
    saveConfigAtomic(configPath, daemonConfig);
    vi.stubEnv('PATH', '');
    app = buildServer({
      config: daemonConfig,
      configPath,
      sessionManager: new SessionManager({} as never, { projectsRoot: home, generalDir: home }),
      extensionsHomeDir: home,
    });
    await app.ready();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  const shared = async () =>
    (await app.inject({ method: 'GET', url: '/api/extensions/shared', headers })).json<SharedExtensionsResponse>();
  const toggle = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/extensions/shared/toggle', headers, payload });
  const catalog = async (agent: AgentType) =>
    (await app.inject({ method: 'GET', url: `/api/extensions/catalog?agent=${agent}`, headers })).json<{
      mcps: ExtensionItem[];
      skills: ExtensionItem[];
      replacesNativeMcps?: boolean;
    }>();

  it('requires auth', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/extensions/shared' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/skills', payload: {} })).statusCode).toBe(401);
  });

  it('lists common servers and shared skills without secrets', async () => {
    skill(home, AGENTS, 'one');
    const res = await shared();
    expect(res.browser).toEqual({ connected: false });
    expect(res.items.map((i) => `${i.kind}:${i.id}`)).toEqual(['mcp:docs', 'skill:one', 'mcp:pw']);
    expect(Object.keys(res.items[0]!.engines)).toHaveLength(9);
    expect(JSON.stringify(res)).not.toContain('SECRET');
  });

  it('validates the toggle payload', async () => {
    expect((await toggle({ kind: 'plugin', id: 'pw', enabled: true })).statusCode).toBe(400);
    expect((await toggle({ kind: 'mcp', id: 'pw', enabled: 'x' })).statusCode).toBe(400);
    expect((await toggle({ kind: 'mcp', id: 'only', enabled: false })).statusCode).toBe(404);
    expect((await toggle({ kind: 'skill', id: 'nope', enabled: false })).statusCode).toBe(404);
  });

  it('toggles a server on the common entry and overrides, keeping secrets', async () => {
    daemonConfig.mcpServers!.engines!.claude = { pw: { type: 'stdio', command: 'other' } };
    const res = (await toggle({ kind: 'mcp', id: 'pw', enabled: false })).json<SharedExtensionsResponse>();
    const pw = res.items.find((i) => i.id === 'pw')!;
    expect(pw.enabled).toBe(false);
    expect(pw.engines.claude.active).toBe(false);
    const stored = await loadOrCreateConfig({ configPath });
    expect(stored.mcpServers!.common!.pw).toMatchObject({ enabled: false, env: { T: 'SECRET' } });
    expect(stored.mcpServers!.engines!.claude!.pw!.enabled).toBe(false);

    const picker = await app.inject({ method: 'GET', url: '/api/extensions?agent=claude', headers });
    expect(picker.json().mcps.map((m: ExtensionItem) => m.id)).toEqual(['docs']);
    await toggle({ kind: 'mcp', id: 'docs', enabled: false });
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { native: { command: 'x' } } }));
    const none = await app.inject({ method: 'GET', url: '/api/extensions?agent=claude', headers });
    expect(none.json().mcps).toEqual([]);

    await toggle({ kind: 'mcp', id: 'pw', enabled: true });
    expect(daemonConfig.mcpServers!.common!.pw).not.toHaveProperty('enabled');
  });

  it('catalog shares ids and the global switch with the shared list', async () => {
    skill(home, AGENTS, 'one');
    skill(home, AGENTS, 'own');
    skill(home, '.claude/skills', 'own');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { pw: { command: 'x' }, mine: { command: 'y' } } }));
    await toggle({ kind: 'mcp', id: 'pw', enabled: false });
    await toggle({ kind: 'skill', id: 'one', enabled: false });
    const res = await catalog('claude');
    expect(res.replacesNativeMcps).toBe(true);
    expect(res.mcps.map((m) => m.id)).toEqual(['docs', 'pw', 'mine', 'claude.ai']);
    expect(res.mcps[1]).toMatchObject({ enabled: false, shared: true });
    expect(res.mcps[1]!.toggleable).toBeUndefined();
    const one = res.skills.find((s) => s.id === 'one')!;
    expect(one).toMatchObject({ enabled: false, shared: true, inactive: true });
    expect(one.toggleable).toBeUndefined();
    expect(res.skills.find((s) => s.id === 'shared:own')).toMatchObject({ shared: true, toggleable: false });
    expect(res.skills.find((s) => s.id === 'own')!.shared).toBeUndefined();

    const codex = await catalog('codex');
    expect(codex.mcps.find((m) => m.id === 'only')).toMatchObject({ toggleable: false });
    expect(codex.mcps.find((m) => m.id === 'only')!.shared).toBeUndefined();
    const sharedIds = (await shared()).items.map((i) => i.id);
    for (const item of [...codex.mcps, ...codex.skills].filter((i) => i.shared && !i.id.startsWith('shared:'))) {
      expect(sharedIds).toContain(item.id);
      expect(item.toggleable).toBeUndefined();
    }
  });

  it('says which engines cannot switch an item off', async () => {
    skill(home, AGENTS, 'one');
    fs.mkdirSync(path.join(home, '.kimi-code'));
    fs.writeFileSync(path.join(home, '.kimi-code', 'mcp.json'), JSON.stringify({ mcpServers: { pw: {} } }));
    await toggle({ kind: 'mcp', id: 'pw', enabled: false });
    const res = (await toggle({ kind: 'skill', id: 'one', enabled: false })).json<SharedExtensionsResponse>();
    const one = res.items.find((i) => i.id === 'one')!;
    for (const agent of ['claude', 'opencode', 'codex', 'native'] as const) expect(one.engines[agent].active).toBe(false);
    for (const agent of ['agy', 'copilot', 'kimi', 'grok', 'mistral'] as const) expect(one.engines[agent].reason).toContain('still loads');
    const pw = res.items.find((i) => i.id === 'pw')!;
    expect(pw.engines.kimi).toMatchObject({ active: true, reason: expect.stringContaining('still loads') });
    expect((await catalog('kimi')).skills[0]).toMatchObject({ enabled: false, inactive: true });
    expect((await loadOrCreateConfig({ configPath })).disabledSharedSkills).toEqual(['one']);
    await toggle({ kind: 'skill', id: 'one', enabled: true });
    expect(daemonConfig.disabledSharedSkills).toBeUndefined();
  });

  it('creates a skill and answers 409 on a second time', async () => {
    const payload = { name: 'new-one', description: 'd', instructions: 'i' };
    const post = () => app.inject({ method: 'POST', url: '/api/skills', headers, payload });
    expect((await post()).json<SharedExtensionsResponse>().items.map((i) => i.id)).toContain('new-one');
    expect((await post()).statusCode).toBe(409);
  });

  it('detects enabled TOML [mcp_servers.<name>] headers, subtables, dotted keys, and inline entries for grok', async () => {
    fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.grok', 'config.toml'),
      [
        'mcp_servers.dotted = { command = "npx" }',
        'mcp_servers."dotted-quoted" = { url = "https://example.com/d" }',
        'mcp_servers.dotted_off = { command = "x", enabled = false }',
        '# [mcp_servers.commented]',
        '[mcp_servers]',
        'inline_on = { command = "y" }',
        'inline_off = { command = "z", enabled = false }',
        '[mcp_servers.pw]',
        'command = "npx"',
        '[mcp_servers.pw.env]',
        'enabled = false',
        '[mcp_servers.sub_only.env]',
        'TOKEN = "abc"',
        '[mcp_servers."quoted-one"] # inline comment',
        'url = "https://example.com/mcp"',
        "[mcp_servers.'single_one']",
        'url = "https://example.com/mcp2"',
        '[mcp_servers.off_one]',
        'command = "x"',
        'enabled = false',
        '[mcp_servers.re_on]',
        'command = "y"',
        'enabled = false',
        'enabled = true # re-enabled',
        '[other]',
        'enabled = false',
      ].join('\n'),
    );
    const { stillLoadsNativeMcp, tomlMcpServerIds } = await import('../src/sharedExtensions.js');
    expect(tomlMcpServerIds(path.join(home, '.grok', 'config.toml'))).toEqual([
      'dotted',
      'dotted-quoted',
      'inline_on',
      'pw',
      'sub_only',
      'quoted-one',
      'single_one',
      're_on',
    ]);
    expect(stillLoadsNativeMcp('grok', 'pw', home)).toBe(true);
    expect(stillLoadsNativeMcp('grok', 'dotted', home)).toBe(true);
    expect(stillLoadsNativeMcp('grok', 'inline_on', home)).toBe(true);
    expect(stillLoadsNativeMcp('grok', 'sub_only', home)).toBe(true);
    expect(stillLoadsNativeMcp('grok', 'dotted_off', home)).toBe(false);
    expect(stillLoadsNativeMcp('grok', 'inline_off', home)).toBe(false);
    expect(stillLoadsNativeMcp('grok', 'quoted-one', home)).toBe(true);
    expect(stillLoadsNativeMcp('grok', 'off_one', home)).toBe(false);
    expect(stillLoadsNativeMcp('grok', 'commented', home)).toBe(false);
  });

  it('detects enabled TOML [[mcp_servers]] array-of-tables entries for mistral', async () => {
    const vibeDir = path.join(home, '.vibe');
    fs.mkdirSync(vibeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vibeDir, 'config.toml'),
      [
        '# [[mcp_servers]]',
        '# name = "commented"',
        '[[mcp_servers]]',
        'name = "stdio_srv" # inline comment',
        'transport = "stdio"',
        'command = "npx"',
        'args = ["-y", "@example/mcp"]',
        '[mcp_servers.env]',
        'name = "wrong_nested_name"',
        'enabled = false',
        '[[mcp_servers]]',
        "name = 'http_srv'",
        'transport = "streamable-http"',
        'url = "https://example.com/mcp"',
        '[mcp_servers.auth]',
        'type = "bearer"',
        'enabled = false',
        '[[mcp_servers]]',
        'enabled = false',
        'name = "disabled_first"',
        'command = "node"',
        '[[mcp_servers]]',
        'name = "disabled_last"',
        'url = "https://example.com/off"',
        'enabled = false',
        '[[other_array]]',
        'name = "not_mcp"',
      ].join('\n'),
    );
    const { parseTomlMcpServerArray, stillLoadsNativeMcp, tomlMcpServerArrayIds } = await import('../src/sharedExtensions.js');
    const configPath = path.join(vibeDir, 'config.toml');
    expect(parseTomlMcpServerArray(configPath)).toEqual([
      { name: 'stdio_srv', command: 'npx', args: ['-y', '@example/mcp'], enabled: true },
      { name: 'http_srv', url: 'https://example.com/mcp', enabled: true },
      { name: 'disabled_first', command: 'node', enabled: false },
      { name: 'disabled_last', url: 'https://example.com/off', enabled: false },
    ]);
    expect(tomlMcpServerArrayIds(configPath)).toEqual(['stdio_srv', 'http_srv']);
    expect(stillLoadsNativeMcp('mistral', 'stdio_srv', home, {})).toBe(true);
    expect(stillLoadsNativeMcp('mistral', 'http_srv', home, {})).toBe(true);
    expect(stillLoadsNativeMcp('mistral', 'wrong_nested_name', home, {})).toBe(false);
    expect(stillLoadsNativeMcp('mistral', 'disabled_first', home, {})).toBe(false);
    expect(stillLoadsNativeMcp('mistral', 'disabled_last', home, {})).toBe(false);
    expect(stillLoadsNativeMcp('mistral', 'commented', home, {})).toBe(false);
    expect(stillLoadsNativeMcp('mistral', 'not_mcp', home, {})).toBe(false);

    const customVibe = path.join(home, 'custom-vibe');
    fs.mkdirSync(customVibe, { recursive: true });
    fs.writeFileSync(path.join(customVibe, 'config.toml'), '[[mcp_servers]]\nname = "custom_srv"\nurl = "https://example.com"\n');
    expect(stillLoadsNativeMcp('mistral', 'custom_srv', home, { VIBE_HOME: customVibe })).toBe(true);
    expect(stillLoadsNativeMcp('mistral', 'stdio_srv', home, { VIBE_HOME: customVibe })).toBe(false);
  });
});
