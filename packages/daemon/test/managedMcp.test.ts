import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { removeHelmMcpConfig, writeHelmMcpConfig } from '../src/helmMcp/config.js';
import {
  autoAllowRules,
  REDACTED,
  redactManagedMcp,
  resolveManagedMcp,
  toAcpMcpEntry,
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
const helmMcp = { sessionId: 'sess-mm', url: 'http://127.0.0.1:1/mcp', token: 'abc' };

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
    expect(adapter.buildArgs({ cwd: '/x', helmMcp })).toEqual(adapter.buildArgs({ cwd: '/x', helmMcp, managedMcp: undefined }));
  });
  it('adds strict-mcp-config and allowed tools, ignoring the user override', () => {
    const managedMcp = resolveManagedMcp(config, 'claude');
    const args = new ClaudeAdapter().buildArgs({ cwd: '/x', helmMcp, managedMcp, enabledMcps: ['playwright'] });
    expect(args).toContain('--strict-mcp-config');
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1);
    const i = args.indexOf('--allowedTools');
    expect(args.slice(i, i + 3)).toEqual(['--allowedTools', 'mcp__tillr', '--permission-prompt-tool']);
    expect(args).not.toContain('mcp__playwright__*');
  });
  it('stays strict when the per-chat filter leaves nothing', () => {
    const args = new ClaudeAdapter().buildArgs({ cwd: '/x', helmMcp, managedMcp: {} });
    expect(args).toContain('--strict-mcp-config');
  });
  it('writes managed servers into the 0600 helm config and removes it', () => {
    const file = writeHelmMcpConfig('sess-mm', helmMcp.url, helmMcp.token, resolveManagedMcp(config, 'claude'));
    try {
      const body = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(Object.keys(body.mcpServers)).toEqual(['playwright', 'docs', 'tillr']);
      expect(body.mcpServers.playwright).toEqual({ type: 'stdio', command: 'npx', args: ['pw'], env: { TOKEN: 's3cret' } });
      expect(body.mcpServers.docs.headers.Authorization).toBe('Bearer x');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      removeHelmMcpConfig('sess-mm');
    }
    expect(fs.existsSync(file)).toBe(false);
  });
  it('skips with a warning in safe mode or without a helm session, never logging secrets', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const managedMcp = resolveManagedMcp(config, 'claude');
    const safe = new ClaudeAdapter().buildArgs({ cwd: '/x', helmMcp, managedMcp, safeMode: true });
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

describe('permissions and session manager', () => {
  it('allows autoAllow servers even under the strict preset', () => {
    const rules = autoAllowRules(resolveManagedMcp(config, 'claude'));
    const call = (tool: string) => normalizeClaudeCall(tool, {}, '/w', '/h');
    const policy = { preset: 'strict' as const, rules };
    expect(evaluate(policy, call('mcp__playwright__click'), { workspace: '/w', home: '/h' }, new SessionGrants()).effect).toBe('allow');
    expect(evaluate(policy, call('mcp__docs__search'), { workspace: '/w', home: '/h' }, new SessionGrants()).effect).toBe('ask');
  });

  it('passes managed servers to claude/agy only, with allow rules, and skips codex', async () => {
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
    const adapters = { claude: adapterFor('claude'), agy: adapterFor('agy'), codex: adapterFor('codex'), opencode: adapterFor('opencode') };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-'));
    const manager = new SessionManager(adapters as never, {
      projectsRoot: dir, generalDir: dir, managedMcp: () => config,
    });
    for (const agent of ['claude', 'codex'] as const) {
      const s = await manager.createSession({ agent, cwd: dir, enabledMcps: agent === 'claude' ? ['docs'] : undefined });
      manager.sendMessage(s.sessionId, 'hi');
    }
    expect(Object.keys(seen.claude?.managedMcp ?? {})).toEqual(['docs']);
    expect(seen.codex?.managedMcp).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    // Legacy selection naming no managed server means no filter.
    const legacy = await manager.createSession({ agent: 'claude', cwd: dir, enabledMcps: ['user-only'] });
    manager.sendMessage(legacy.sessionId, 'hi');
    expect(Object.keys(seen.claude?.managedMcp ?? {})).toEqual(['playwright', 'docs']);
    // autoAllow rules: claude only, never for delegated sessions or agy.
    const rulesOf = (p?: { permissionPolicy?: { rules?: { tool?: string }[] } }) => (p?.permissionPolicy?.rules ?? []).map((r) => r.tool);
    expect(rulesOf(seen.claude)).toContain('mcp__playwright__*');
    const agy = await manager.createSession({ agent: 'agy', cwd: dir });
    manager.sendMessage(agy.sessionId, 'hi');
    expect(rulesOf(seen.agy)).not.toContain('mcp__playwright__*');
    expect(rulesOf(manager.getSessionPermissions(legacy.sessionId, 'claude') ?? undefined)).not.toContain('mcp__playwright__*');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
