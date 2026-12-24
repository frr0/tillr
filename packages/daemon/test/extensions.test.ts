import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import {
  AGY_HOOK_KEY,
  buildClaudeSessionSettings,
  ensureAgyHooks,
  listAgyMcpsSync,
  listClaudeMcpsSync,
  toggleExtension,
  writeSessionMcpOverride,
} from '../src/extensions.js';

const tmpDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-ext-test-'));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('extensions service', () => {
  it('lists and toggles agy MCP servers in .gemini/settings.json', async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          rea: { command: 'npx', args: ['rea'] },
          booking: { command: 'npx', args: ['booking'], disabled: true },
        },
      }),
    );

    expect(listAgyMcpsSync(home)).toEqual([
      { id: 'booking', name: 'booking', enabled: false },
      { id: 'rea', name: 'rea', enabled: true },
    ]);

    await toggleExtension({ agent: 'agy', kind: 'mcp', id: 'rea', enabled: false }, home);
    await toggleExtension({ agent: 'agy', kind: 'mcp', id: 'booking', enabled: true }, home);

    expect(listAgyMcpsSync(home)).toEqual([
      { id: 'booking', name: 'booking', enabled: true },
      { id: 'rea', name: 'rea', enabled: false },
    ]);

    const overrideFile = writeSessionMcpOverride('agy', ['booking'], home);
    expect(overrideFile).toBeTruthy();
    const parsed = JSON.parse(fs.readFileSync(overrideFile!, 'utf8'));
    expect(parsed.mcpServers.booking.disabled).toBeUndefined();
    expect(parsed.mcpServers.rea.disabled).toBe(true);
  });

  it('lists and toggles claude MCP servers via deniedMcpServers', async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          context7: { command: 'npx', args: ['context7'] },
          playwright: { command: 'npx', args: ['playwright'] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({
        deniedMcpServers: [{ serverName: 'playwright' }],
      }),
    );

    expect(listClaudeMcpsSync(home)).toEqual([
      { id: 'context7', name: 'context7', enabled: true },
      { id: 'playwright', name: 'playwright', enabled: false },
      { id: 'claude.ai', name: 'claude.ai connectors', enabled: false },
    ]);

    await toggleExtension({ agent: 'claude', kind: 'mcp', id: 'context7', enabled: false }, home);
    expect(listClaudeMcpsSync(home)).toEqual([
      { id: 'context7', name: 'context7', enabled: false },
      { id: 'playwright', name: 'playwright', enabled: false },
      { id: 'claude.ai', name: 'claude.ai connectors', enabled: false },
    ]);

    const overrideFile = writeSessionMcpOverride('claude', ['context7'], home);
    expect(overrideFile).toBeTruthy();
    const parsed = JSON.parse(fs.readFileSync(overrideFile!, 'utf8'));
    expect(Object.keys(parsed.mcpServers)).toEqual(['context7']);
  });

  it('keeps claude.ai connectors and synced skills off unless the user enables them', async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { context7: { command: 'npx' }, playwright: { command: 'npx' } } }),
    );
    const settingsPath = path.join(home, '.claude', 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { FOO: 'bar' }, syncClaudeAiSkills: true }));

    expect(JSON.parse(buildClaudeSessionSettings(undefined, home))).toEqual({
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
      syncClaudeAiPlugins: false,
    });

    // Picked for a single chat: the other unselected servers stay off.
    expect(JSON.parse(buildClaudeSessionSettings(['claude.ai', 'context7'], home))).toEqual({
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' },
      syncClaudeAiPlugins: false,
      deniedMcpServers: [{ serverName: 'playwright' }],
    });

    await toggleExtension({ agent: 'claude', kind: 'mcp', id: 'claude.ai', enabled: true }, home);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).env).toEqual({
      FOO: 'bar',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
    });
    expect(JSON.parse(buildClaudeSessionSettings(undefined, home)).env).toEqual({
      ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
    });

    const withHook = JSON.parse(buildClaudeSessionSettings(undefined, home, 'http://127.0.0.1:1234/hooks/pre-tool-use'));
    const hookBase = {
      type: 'http',
      url: 'http://127.0.0.1:1234/hooks/pre-tool-use',
      onFailure: 'block',
      headers: { Authorization: 'Bearer $TILLR_HOOK_TOKEN' },
      allowedEnvVars: ['TILLR_HOOK_TOKEN'],
    };
    expect(withHook.hooks.PreToolUse).toEqual([
      { matcher: '^(?!AskUserQuestion$).*', hooks: [{ ...hookBase, timeout: 30 }] },
      { matcher: 'AskUserQuestion', hooks: [{ ...hookBase, timeout: 3600 }] },
    ]);
    expect(withHook.httpHookAllowedEnvVars).toEqual(['TILLR_HOOK_TOKEN']);

    const args = new ClaudeAdapter().buildArgs({ cwd: '/tmp', enabledMcps: ['claude.ai'] });
    expect(args).toContain('--settings');
    expect(args).not.toContain('--strict-mcp-config');
  });

  it('builds credit-saving CLI args for both agy and claude adapters', () => {
    const agy = new AgyAdapter();
    const agyArgs = agy.buildArgs({
      cwd: '/tmp',
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: [],
    });
    expect(agyArgs).toContain('--effort');
    expect(agyArgs).toContain('low');
    expect(agyArgs).toContain('--disable-slash-commands');
    expect(agyArgs).not.toContain('--settings');

    const claude = new ClaudeAdapter();
    const claudeLiteArgs = claude.buildArgs({
      cwd: '/tmp',
      effort: 'medium',
      disableSkills: true,
      enabledMcps: [],
    });
    expect(claudeLiteArgs).toContain('--effort');
    expect(claudeLiteArgs).toContain('medium');
    expect(claudeLiteArgs).toContain('--disable-slash-commands');
    expect(claudeLiteArgs).toContain('--strict-mcp-config');
    expect(claudeLiteArgs).not.toContain('--mcp-config');

    const claudeSafeArgs = claude.buildArgs({
      cwd: '/tmp',
      safeMode: true,
      disableSkills: true,
    });
    expect(claudeSafeArgs).toContain('--safe-mode');
    expect(claudeSafeArgs).not.toContain('--disable-slash-commands');
  });
});

describe('ensureAgyHooks', () => {
  it('creates hooks.json, preserves other keys, is idempotent, and refuses malformed JSON', () => {
    const home = makeTempHome();
    const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(ensureAgyHooks({ homeDir: home, nodePath: '/usr/bin/node', scriptPath: '/opt/agyHook.js' })).toBe(true);
      const created = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      expect(created).toEqual({
        [AGY_HOOK_KEY]: {
          PreToolUse: [
            {
              matcher: 'ask_question|ask_user_question',
              hooks: [
                {
                  type: 'command',
                  command: '"/usr/bin/node" "/opt/agyHook.js"',
                  timeout: 3600,
                },
              ],
            },
          ],
        },
      });
      // Idempotent second call skips write.
      expect(ensureAgyHooks({ homeDir: home, nodePath: '/usr/bin/node', scriptPath: '/opt/agyHook.js' })).toBe(false);

      // Preserves unrelated top-level keys.
      fs.writeFileSync(hooksPath, JSON.stringify({ other: { enabled: true } }));
      expect(ensureAgyHooks({ homeDir: home, nodePath: '/usr/bin/node', scriptPath: '/opt/agyHook.js' })).toBe(true);
      const merged = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      expect(merged.other).toEqual({ enabled: true });
      expect(merged[AGY_HOOK_KEY]).toBeDefined();

      // Refuses to overwrite malformed JSON.
      fs.writeFileSync(hooksPath, '{not valid json');
      expect(ensureAgyHooks({ homeDir: home, nodePath: '/usr/bin/node', scriptPath: '/opt/agyHook.js' })).toBe(false);
      expect(fs.readFileSync(hooksPath, 'utf8')).toBe('{not valid json');
      expect(warn).toHaveBeenCalled();

      // Refuses to overwrite non-object JSON.
      fs.writeFileSync(hooksPath, '[]');
      expect(ensureAgyHooks({ homeDir: home, nodePath: '/usr/bin/node', scriptPath: '/opt/agyHook.js' })).toBe(false);
      expect(fs.readFileSync(hooksPath, 'utf8')).toBe('[]');
    } finally {
      warn.mockRestore();
    }
  });
});
