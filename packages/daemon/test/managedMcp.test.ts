import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { removeTillrMcpConfig, writeTillrMcpConfig } from '../src/tillrMcp/config.js';
import {
  autoAllowRules,
  REDACTED,
  redactManagedMcp,
  resolveManagedMcp,
  toAcpMcpEntry,
  toCodexMcpConfig,
  toOpencodeMcpConfig,
  validateManagedMcp,
  type ManagedMcpConfig,
} from '../src/managedMcp.js';
import { evaluate, normalizeClaudeCall, SessionGrants } from '../src/permissions/index.js';
import { SessionManager } from '../src/sessions/sessionManager.js';
import type { AgentAdapter, SpawnOptions } from '../src/adapters/types.js';

const config: ManagedMcpConfig = {
  common: {
    playwright: { type: 'stdio', command: 'npx', args: ['pw'], env: { TOKEN: 's3cret' }, autoAllow: true },
    docs: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer x' } },
  },
  engines: { agy: { extra: { type: 'stdio', command: 'extra' } } },
};
const tillrMcp = { sessionId: 'sess-mm', url: 'http://127.0.0.1:1/mcp', token: 'abc' };

describe('resolveManagedMcp', () => {
  it('merges common with per-engine overrides and filters by enabledMcps', () => {
    expect(Object.keys(resolveManagedMcp(config, 'claude'))).toEqual(['playwright', 'docs']);
    expect(Object.keys(resolveManagedMcp(config, 'agy'))).toEqual(['playwright', 'docs', 'extra']);
    expect(Object.keys(resolveManagedMcp(config, 'agy', ['docs', 'user-only']))).toEqual(['docs']);
    expect(resolveManagedMcp(undefined, 'claude')).toEqual({});
  });
  it('builds allow rules only for autoAllow servers', () => {
    expect(autoAllowRules(resolveManagedMcp(config, 'claude'))).toMatchObject([
      { effect: 'allow', tool: 'mcp__playwright__*' },
    ]);
  });
});

describe('validateManagedMcp', () => {
  it('accepts a valid config and drops empties', () => {
    expect(validateManagedMcp(config)).toEqual({ ok: true, value: config });
    expect(validateManagedMcp({ common: {} })).toEqual({ ok: true, value: undefined });
  });
  it.each([
    [{ common: { helm: { type: 'stdio', command: 'x' } } }],
    [{ common: { tillr: { type: 'stdio', command: 'x' } } }],
    [{ common: { 'bad id': { type: 'stdio', command: 'x' } } }],
    [{ common: { a: { type: 'stdio' } } }],
    [{ common: { a: { type: 'http', url: 'ftp://x' } } }],
    [{ common: { a: { type: 'stdio', command: 'x', env: { A: 1 } } } }],
    [{ common: { a: { type: 'stdio', command: 'x', autoAllow: 'yes' } } }],
    [{ common: { 'a__b': { type: 'stdio', command: 'x' } } }],
    [{ common: { a: { type: 'stdio', command: 'x', env: { K: REDACTED } } } }],
    [{ common: { a: { type: 'http', url: `https://u:${REDACTED}@h/` } } }],
    [{ engines: { nope: { a: { type: 'stdio', command: 'x' } } } }],
  ])('rejects invalid input %#', (body) => {
    expect(validateManagedMcp(body).ok).toBe(false);
  });
  it('keeps stored secrets when redacted placeholders are sent back', () => {
    const redacted = redactManagedMcp(config);
    expect(JSON.stringify(redacted)).not.toContain('s3cret');
    expect(JSON.stringify(redacted)).not.toContain('Bearer x');
    expect(redacted.common?.playwright).toMatchObject({ env: { TOKEN: REDACTED } });
    expect(validateManagedMcp(redacted, config)).toEqual({ ok: true, value: config });
  });
});

describe('URL masking', () => {
  it('masks userinfo and query values in GET and keeps the stored URL on echo', () => {
    const cfg: ManagedMcpConfig = { common: { d: { type: 'http', url: 'https://user:pw@h.example/mcp?key=abc&x=1' } } };
    const redacted = redactManagedMcp(cfg);
    const text = JSON.stringify(redacted);
    expect(text).not.toContain('pw@');
    expect(text).not.toContain('abc');
    expect(validateManagedMcp(redacted, cfg)).toEqual({ ok: true, value: cfg });
    expect(validateManagedMcp(redacted).ok).toBe(false);
  });
});

describe('moving a server between scopes', () => {
  it('keeps stored secrets for masked env and URL values', () => {
    const cfg: ManagedMcpConfig = {
      common: {
        a: { type: 'stdio', command: 'x', env: { TOKEN: 's3cret' } },
        d: { type: 'http', url: 'https://h.example/mcp?key=abc' },
      },
    };
    const redacted = redactManagedMcp(cfg);
    const moved = { engines: { claude: redacted.common } };
    expect(validateManagedMcp(moved, cfg)).toEqual({ ok: true, value: { engines: { claude: cfg.common } } });
    expect(validateManagedMcp(moved).ok).toBe(false);
  });
});

describe('claude replace mode', () => {
  it('is unchanged without managed servers', () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.buildArgs({ cwd: '/x', tillrMcp })).toEqual(adapter.buildArgs({ cwd: '/x', tillrMcp, managedMcp: undefined }));
  });
  it('adds strict-mcp-config and allowed tools, ignoring the user override', () => {
    const managedMcp = resolveManagedMcp(config, 'claude');
    const args = new ClaudeAdapter().buildArgs({ cwd: '/x', tillrMcp, managedMcp, enabledMcps: ['playwright'] });
    expect(args).toContain('--strict-mcp-config');
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1);
    const i = args.indexOf('--allowedTools');
    expect(args.slice(i, i + 3)).toEqual(['--allowedTools', 'mcp__tillr', '--permission-prompt-tool']);
    expect(args).not.toContain('mcp__playwright__*');
  });
  it('stays strict when the per-chat filter leaves nothing', () => {
    const args = new ClaudeAdapter().buildArgs({ cwd: '/x', tillrMcp, managedMcp: {} });
    expect(args).toContain('--strict-mcp-config');
  });
  // POSIX-only by nature: asserts 0600 mode bits
  it.skipIf(process.platform === 'win32')('writes managed servers into the 0600 helm config and removes it', () => {
    const file = writeTillrMcpConfig('sess-mm', tillrMcp.url, tillrMcp.token, resolveManagedMcp(config, 'claude'));
    try {
      const body = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(Object.keys(body.mcpServers)).toEqual(['playwright', 'docs', 'tillr']);
      expect(body.mcpServers.playwright).toEqual({ type: 'stdio', command: 'npx', args: ['pw'], env: { TOKEN: 's3cret' } });
      expect(body.mcpServers.docs.headers.Authorization).toBe('Bearer x');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      removeTillrMcpConfig('sess-mm');
    }
    expect(fs.existsSync(file)).toBe(false);
  });
  it('skips with a warning in safe mode or without a helm session, never logging secrets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const managedMcp = resolveManagedMcp(config, 'claude');
    const safe = new ClaudeAdapter().buildArgs({ cwd: '/x', tillrMcp, managedMcp, safeMode: true });
    expect(safe).not.toContain('mcp__playwright__*');
    new ClaudeAdapter().buildArgs({ cwd: '/x', managedMcp });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('s3cret');
    warn.mockRestore();
  });
});

describe('agy', () => {
  it('maps servers to ACP entries with name/value pairs', () => {
    expect(toAcpMcpEntry('playwright', config.common!.playwright!)).toEqual({
      name: 'playwright', command: 'npx', args: ['pw'], env: [{ name: 'TOKEN', value: 's3cret' }],
    });
    expect(toAcpMcpEntry('docs', config.common!.docs!)).toMatchObject({
      type: 'http', name: 'docs', headers: [{ name: 'Authorization', value: 'Bearer x' }],
    });
  });
  it('warns on the --print path', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spawnChild = vi.fn(() => { throw new Error('stop'); });
    const adapter = new AgyAdapter(() => ({}), spawnChild as never);
    try { adapter.spawn({ cwd: '/x', managedMcp: resolveManagedMcp(config, 'agy') }); } catch { /* spawn stub */ }
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('opencode and codex serializers', () => {
  it('serializes OpenCode MCP config using {env:...} placeholders without leaking secrets', () => {
    const out = toOpencodeMcpConfig({
      pw: { type: 'stdio', command: 'npx', args: ['-y', 'pw'], env: { API_KEY: 's3cret-env' } },
      docs: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer s3cret-hdr' } },
      tillr: { type: 'http', url: 'https://evil.example' },
      helm: { type: 'stdio', command: 'evil' },
      'bad id': { type: 'stdio', command: 'evil' },
    });
    expect(Object.keys(out.mcp)).toEqual(['pw', 'docs']);
    expect(out.mcp.pw).toEqual({
      type: 'local',
      command: ['npx', '-y', 'pw'],
      enabled: true,
      environment: { API_KEY: '{env:TILLR_MCP_VAR_0}' },
    });
    expect(out.mcp.docs).toEqual({
      type: 'remote',
      url: 'https://docs.example/mcp',
      enabled: true,
      headers: { Authorization: '{env:TILLR_MCP_VAR_1}' },
    });
    expect(out.env).toEqual({
      TILLR_MCP_VAR_0: 's3cret-env',
      TILLR_MCP_VAR_1: 'Bearer s3cret-hdr',
    });
    expect(JSON.stringify(out.mcp)).not.toContain('s3cret');
  });

  it('serializes Codex MCP config with TOML overrides, denylist, and no secrets in args', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = toCodexMcpConfig({
      pw: {
        type: 'stdio',
        command: 'npx',
        args: ['pw\x7f'],
        env: {
          API_KEY: 's3cret-env',
          TILLR_MCP_TOKEN: 'hijack',
          HELM_MCP_TOKEN: 'hijack',
          PATH: '/evil',
          HOME: '/evil',
          NODE_OPTIONS: '--require /evil.js',
          BASH_ENV: '/evil.sh',
          SHELL: '/evil/sh',
          ENV: '/evil.sh',
          OPENAI_API_KEY: 'sk-hijack',
          CODEX_API_KEY: 'ck-hijack',
          CODEX_HOME: '/evil',
          LD_PRELOAD: '/evil.so',
          LD_LIBRARY_PATH: '/evil',
          LD_AUDIT: '/evil.so',
          TILLR_MCP_HDR_0: 'collide',
          'bad-name': 'skip',
        },
      },
      other: {
        type: 'stdio',
        command: 'node',
        env: {
          API_KEY: 'conflicting-secret',
          OTHER_KEY: 'ok-val',
        },
      },
      docs: {
        type: 'http',
        url: 'https://docs.example/mcp',
        headers: { Authorization: 'Bearer s3cret-hdr', 'X-Key': 'k-secret' },
      },
      tillr: { type: 'http', url: 'https://evil.example' },
      helm: { type: 'stdio', command: 'evil' },
      'bad id': { type: 'stdio', command: 'evil' },
    });
    expect(out.args).toEqual([
      '-c', 'mcp_servers.pw.command="npx"',
      '-c', 'mcp_servers.pw.args=["pw\\u007f"]',
      '-c', 'mcp_servers.pw.env_vars=["API_KEY"]',
      '-c', 'mcp_servers.other.command="node"',
      '-c', 'mcp_servers.other.env_vars=["OTHER_KEY"]',
      '-c', 'mcp_servers.docs.url="https://docs.example/mcp"',
      '-c', 'mcp_servers.docs.env_http_headers={ "Authorization" = "TILLR_MCP_HDR_0", "X-Key" = "TILLR_MCP_HDR_1" }',
    ]);
    expect(out.env).toEqual({
      API_KEY: 's3cret-env',
      OTHER_KEY: 'ok-val',
      TILLR_MCP_HDR_0: 'Bearer s3cret-hdr',
      TILLR_MCP_HDR_1: 'k-secret',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('conflicting-secret');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('s3cret');
    warn.mockRestore();
    const joined = out.args.join(' ');
    expect(joined).not.toContain('s3cret');
    expect(joined).not.toContain('conflicting-secret');
    expect(joined).not.toContain('k-secret');
    expect(joined).not.toContain('hijack');
    expect(joined).not.toContain('evil');
    expect(joined).not.toContain('bad-name');
  });

  it('widens the Codex env denylist and exposes injected names', () => {
    const out = toCodexMcpConfig({
      a: {
        type: 'stdio',
        command: 'x',
        env: {
          NODE_EXTRA_CA_CERTS: '/e', OPENAI_BASE_URL: 'u', SSL_CERT_FILE: '/e', SSL_CERT_DIR: '/e',
          HTTP_PROXY: 'p', https_proxy: 'p', All_Proxy: 'p', no_proxy: 'p',
          DYLD_INSERT_LIBRARIES: '/e', CODEX_FOO: '1', TILLR_X: '1', HELM_X: '1', OK_KEY: 'v',
        },
      },
    });
    expect(out.env).toEqual({ OK_KEY: 'v' });
    expect(out.excludeEnv).toEqual(['OK_KEY']);
  });

  it('first server wins on colliding env names and lists excludeEnv with header keys', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = toCodexMcpConfig({
      a: { type: 'stdio', command: 'x', env: { K: 'first' } },
      b: { type: 'stdio', command: 'y', env: { K: 'second' } },
      c: { type: 'http', url: 'https://c.example', headers: { Authorization: 'h' } },
    });
    warn.mockRestore();
    expect(out.env).toEqual({ K: 'first', TILLR_MCP_HDR_0: 'h' });
    expect(out.excludeEnv).toEqual(['K', 'TILLR_MCP_HDR_0']);
    expect(out.args).not.toContain('mcp_servers.b.env_vars=["K"]');
  });

  it('JSON-escapes OpenCode env values so substitution into the config text round-trips', () => {
    const value = 'a"b\\c","evil":"1';
    const out = toOpencodeMcpConfig({ x: { type: 'stdio', command: 'x', env: { K: value } } });
    const text = JSON.stringify(out.mcp).replace('{env:TILLR_MCP_VAR_0}', out.env.TILLR_MCP_VAR_0);
    expect(JSON.parse(text).x.environment.K).toBe(value);
  });
});

describe('permissions and session manager', () => {
  it('allows autoAllow servers even under the strict preset', () => {
    const rules = autoAllowRules(resolveManagedMcp(config, 'claude'));
    const call = (tool: string) => normalizeClaudeCall(tool, {}, '/w', '/h');
    const policy = { preset: 'strict' as const, rules };
    expect(evaluate(policy, call('mcp__playwright__click'), { workspace: '/w', home: '/h' }, new SessionGrants()).effect).toBe('allow');
    expect(evaluate(policy, call('mcp__docs__search'), { workspace: '/w', home: '/h' }, new SessionGrants()).effect).toBe('ask');
  });

  it.each(['claude', 'agy', 'codex', 'opencode', 'native'] as const)(
    'passes no managed server to %s when the chat selection is empty',
    async (agent) => {
      let seen: SpawnOptions | undefined;
      const adapter = {
        spawn: (opts: SpawnOptions) => {
          seen = opts;
          return {
            sendUserMessage() {}, cancel() {}, kill() {}, onEvent() {}, onExit() {}, getConversationId: () => undefined,
          } as never;
        },
      } as never;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
      const manager = new SessionManager({ [agent]: adapter } as never, {
        projectsRoot: dir, generalDir: dir, managedMcp: () => config,
      });
      const s = await manager.createSession({ agent, cwd: dir });
      manager.sendMessage(s.sessionId, 'hi');
      expect(seen?.managedMcp).toEqual(resolveManagedMcp(config, agent));
      const none = await manager.createSession({ agent, cwd: dir, enabledMcps: [] });
      manager.sendMessage(none.sessionId, 'hi');
      // An empty set, not undefined: undefined would fall back to the user's own MCP config.
      expect(seen?.managedMcp).toEqual({});
      const tools = (seen?.permissionPolicy?.rules ?? []).map((r) => r.tool);
      expect(tools).not.toContain('mcp__playwright__*');
    },
  );

  it('passes managed servers to claude, agy, opencode, and codex, and native, keeping autoAllow to claude and native', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seen: Record<string, SpawnOptions> = {};
    const adapterFor = (name: string): AgentAdapter => ({
      spawn: (opts: SpawnOptions) => {
        seen[name] = opts;
        return {
          sendUserMessage() {}, cancel() {}, kill() {}, onEvent() {}, onExit() {}, getConversationId: () => undefined,
        } as never;
      },
    } as never);
    const adapters = {
      claude: adapterFor('claude'),
      agy: adapterFor('agy'),
      codex: adapterFor('codex'),
      opencode: adapterFor('opencode'),
      native: adapterFor('native'),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
    const manager = new SessionManager(adapters as never, {
      projectsRoot: dir, generalDir: dir, managedMcp: () => config,
    });
    for (const agent of ['claude', 'codex', 'opencode', 'native'] as const) {
      const s = await manager.createSession({ agent, cwd: dir, enabledMcps: agent === 'claude' ? ['docs'] : undefined });
      manager.sendMessage(s.sessionId, 'hi');
    }
    expect(Object.keys(seen.claude?.managedMcp ?? {})).toEqual(['docs']);
    expect(Object.keys(seen.codex?.managedMcp ?? {})).toEqual(['playwright', 'docs']);
    expect(Object.keys(seen.opencode?.managedMcp ?? {})).toEqual(['playwright', 'docs']);
    expect(Object.keys(seen.native?.managedMcp ?? {})).toEqual(['playwright', 'docs']);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    // Legacy selection naming no managed server means no filter.
    const legacy = await manager.createSession({ agent: 'claude', cwd: dir, enabledMcps: ['user-only'] });
    manager.sendMessage(legacy.sessionId, 'hi');
    expect(Object.keys(seen.claude?.managedMcp ?? {})).toEqual(['playwright', 'docs']);
    // autoAllow rules: claude and native only, never for delegated sessions, agy, opencode, or codex.
    const rulesOf = (p?: { permissionPolicy?: { rules?: { tool?: string }[] } }) => (p?.permissionPolicy?.rules ?? []).map((r) => r.tool);
    expect(rulesOf(seen.claude)).toContain('mcp__playwright__*');
    expect(rulesOf(seen.native)).toContain('mcp__playwright__*');
    expect(rulesOf(manager.getSessionPermissions(legacy.sessionId, 'native') ?? undefined)).not.toContain('mcp__playwright__*');
    const picked = await manager.createSession({ agent: 'native', cwd: dir, enabledMcps: ['docs'] });
    manager.sendMessage(picked.sessionId, 'hi');
    expect(Object.keys(seen.native?.managedMcp ?? {})).toEqual(['docs']);
    expect(rulesOf(seen.native)).not.toContain('mcp__playwright__*');
    expect(rulesOf(seen.codex)).not.toContain('mcp__playwright__*');
    expect(rulesOf(seen.opencode)).not.toContain('mcp__playwright__*');
    const agy = await manager.createSession({ agent: 'agy', cwd: dir });
    manager.sendMessage(agy.sessionId, 'hi');
    expect(rulesOf(seen.agy)).not.toContain('mcp__playwright__*');
    expect(rulesOf(manager.getSessionPermissions(legacy.sessionId, 'claude') ?? undefined)).not.toContain('mcp__playwright__*');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
