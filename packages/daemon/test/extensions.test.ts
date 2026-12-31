import { execFileSync } from 'node:child_process';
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
  listClaudeSkillsSync,
  listExtensions,
  parseGeminiSkillsList,
  removeAgyHooks,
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
      expect.objectContaining({ id: 'booking', name: 'booking', enabled: false }),
      expect.objectContaining({ id: 'rea', name: 'rea', enabled: true }),
    ]);

    await toggleExtension({ agent: 'agy', kind: 'mcp', id: 'rea', enabled: false }, home);
    await toggleExtension({ agent: 'agy', kind: 'mcp', id: 'booking', enabled: true }, home);

    expect(listAgyMcpsSync(home)).toEqual([
      expect.objectContaining({ id: 'booking', name: 'booking', enabled: true }),
      expect.objectContaining({ id: 'rea', name: 'rea', enabled: false }),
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
      expect.objectContaining({ id: 'context7', name: 'context7', enabled: true }),
      expect.objectContaining({ id: 'playwright', name: 'playwright', enabled: false }),
      expect.objectContaining({ id: 'claude.ai', name: 'claude.ai connectors', enabled: false }),
    ]);

    await toggleExtension({ agent: 'claude', kind: 'mcp', id: 'context7', enabled: false }, home);
    expect(listClaudeMcpsSync(home)).toEqual([
      expect.objectContaining({ id: 'context7', name: 'context7', enabled: false }),
      expect.objectContaining({ id: 'playwright', name: 'playwright', enabled: false }),
      expect.objectContaining({ id: 'claude.ai', name: 'claude.ai connectors', enabled: false }),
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
      { matcher: '^(?!(AskUserQuestion|Bash)$|mcp__).*', hooks: [{ ...hookBase, timeout: 30 }] },
      { matcher: '^(Bash$|mcp__)', hooks: [{ ...hookBase, timeout: 3600 }] },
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

describe('skills', () => {
  function writeSkill(home: string, dir: string, fm: string): void {
    fs.mkdirSync(path.join(home, '.claude', 'skills', dir), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'skills', dir, 'SKILL.md'), fm);
  }

  it('lists claude skills with overrides and toggles skillOverrides', async () => {
    const home = makeTempHome();
    writeSkill(home, 'alpha', `---\nname: alpha\ndescription: ${'x'.repeat(150)}\n---\nbody`);
    writeSkill(home, 'beta-dir', '---\ndescription: >\n  Folded\n  text\n---\n');
    writeSkill(home, 'nofm', 'no frontmatter');
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'empty'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'x', skillOverrides: { nofm: 'name-only' } }));

    const skills = listClaudeSkillsSync(home);
    expect(skills.map((s) => s.id)).toEqual(['alpha', 'beta-dir', 'nofm']);
    expect(skills[0].summary!.length).toBeLessThanOrEqual(100);
    expect(skills[0]).toMatchObject({ source: 'native', origin: '~/.claude/skills', enabled: true });
    expect(skills[1].summary).toBe('Folded text');
    expect(skills[2].enabled).toBe(true);

    const res = await toggleExtension({ agent: 'claude', kind: 'skill', id: 'alpha', enabled: false }, home, {});
    expect(res.skills!.find((s) => s.id === 'alpha')!.enabled).toBe(false);
    const file = path.join(home, '.claude', 'settings.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      model: 'x',
      skillOverrides: { nofm: 'name-only', alpha: 'off' },
    });
    await toggleExtension({ agent: 'claude', kind: 'skill', id: 'alpha', enabled: true }, home, {});
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).skillOverrides).toEqual({ nofm: 'name-only' });
    await expect(
      toggleExtension({ agent: 'claude', kind: 'skill', id: 'ghost', enabled: false }, home, {}),
    ).rejects.toThrow(/not found/);
  });

  it('removes the emptied skillOverrides object when the last skill is re-enabled', async () => {
    const home = makeTempHome();
    writeSkill(home, 'alpha', '---\nname: alpha\n---\n');
    const file = path.join(home, '.claude', 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ model: 'x', skillOverrides: { alpha: 'off' } }));
    await toggleExtension({ agent: 'claude', kind: 'skill', id: 'alpha', enabled: true }, home, {});
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'x' });
  });

  it('refuses to modify malformed or non-object settings.json', async () => {
    const home = makeTempHome();
    writeSkill(home, 'alpha', '---\nname: alpha\n---\n');
    const file = path.join(home, '.claude', 'settings.json');
    for (const bad of ['{ "a": ', '[1,2]']) {
      fs.writeFileSync(file, bad);
      await expect(
        toggleExtension({ agent: 'claude', kind: 'skill', id: 'alpha', enabled: false }, home, {}),
      ).rejects.toThrow(/refusing to modify/);
      expect(fs.readFileSync(file, 'utf8')).toBe(bad);
    }
  });

  it('does not overwrite settings.json on a non-ENOENT read error', async () => {
    const home = makeTempHome();
    writeSkill(home, 'alpha', '---\nname: alpha\n---\n');
    // A directory at the settings path makes readFile fail with EISDIR (not ENOENT).
    fs.mkdirSync(path.join(home, '.claude', 'settings.json'));
    await expect(
      toggleExtension({ agent: 'claude', kind: 'skill', id: 'alpha', enabled: false }, home, {}),
    ).rejects.toThrow();
    expect(fs.statSync(path.join(home, '.claude', 'settings.json')).isDirectory()).toBe(true);
  });

  it('reads skillOverrides from settings with trailing commas', () => {
    const home = makeTempHome();
    writeSkill(home, 'alpha', '---\nname: alpha\n---\n');
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ "skillOverrides": { "alpha": "off", }, }');
    expect(listClaudeSkillsSync(home)[0].enabled).toBe(false);
  });

  it('dedupes skills sharing a frontmatter name', () => {
    const home = makeTempHome();
    writeSkill(home, 'a', '---\nname: same\n---\n');
    writeSkill(home, 'b', '---\nname: same\n---\n');
    expect(listClaudeSkillsSync(home).map((s) => s.id)).toEqual(['same']);
  });

  it('only abbreviates the real home directory in gemini locations', () => {
    const out = [
      'a [Enabled]',
      '  Location:    /home/u/.gemini/skills/a/SKILL.md',
      'b [Enabled]',
      '  Location:    /home/u2/skills/b/SKILL.md',
    ].join('\n');
    const items = parseGeminiSkillsList(out, '/home/u');
    expect(items.map((i) => i.origin)).toEqual(['~/.gemini/skills/a', '/home/u2/skills/b']);
  });

  it('parses gemini skills list output', () => {
    const out = [
      'Discovered Agent Skills:',
      '',
      'foo [Enabled]',
      '  Description: Does foo',
      '  Location:    /somewhere/foo/SKILL.md',
      '',
      'bar [Disabled]',
      '  Description: Does bar',
      '  Location:    /somewhere/bar/SKILL.md',
    ].join('\n');
    expect(parseGeminiSkillsList(out)).toEqual([
      { id: 'bar', name: 'bar', enabled: false, source: 'native', summary: 'Does bar', origin: '/somewhere/bar' },
      { id: 'foo', name: 'foo', enabled: true, source: 'native', summary: 'Does foo', origin: '/somewhere/foo' },
    ]);
  });

  it('skips built-in skills as whole blocks', () => {
    const out = [
      'mine [Enabled]',
      '  Description: Mine',
      '  Location:    /somewhere/mine/SKILL.md',
      '',
      'skill-creator [Enabled] [Built-in]',
      '  Description: Built in',
      '  Location:    /usr/lib/builtin/skill-creator/SKILL.md',
    ].join('\n');
    expect(parseGeminiSkillsList(out)).toEqual([
      { id: 'mine', name: 'mine', enabled: true, source: 'native', summary: 'Mine', origin: '/somewhere/mine' },
    ]);
  });

  it('lists and toggles agy skills through an injected gemini runner', async () => {
    const home = makeTempHome();
    const calls: string[][] = [];
    const runGemini = async (args: string[]) => {
      calls.push(args);
      return { stdout: 'foo [Disabled]\n  Description: Does foo\n' };
    };
    const env = { PATH: '' };
    const plain = await listExtensions('agy', home, env, { runGemini });
    expect(plain.skills).toBeUndefined();
    expect(calls).toEqual([]);
    const full = await listExtensions('agy', home, env, { includeSkills: true, runGemini });
    expect(full.skills).toEqual([expect.objectContaining({ id: 'foo', enabled: false })]);
    await toggleExtension({ agent: 'agy', kind: 'skill', id: 'foo', enabled: true }, home, env, { runGemini });
    expect(calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['skills list', 'skills enable', 'skills list']);
  });

  it('returns no skills for engines without skill support', async () => {
    const home = makeTempHome();
    expect((await listExtensions('codex', home)).skills).toEqual([]);
  });
});

describe('ensureAgyHooks & removeAgyHooks', () => {
  // POSIX-only by nature: guarded shell hook scripts
  it.skipIf(process.platform === 'win32')('creates guarded script hook, preserves other keys, is idempotent, and refuses malformed JSON', () => {
    const home = makeTempHome();
    const scriptPath = path.join(home, 'agyHook.js');
    fs.writeFileSync(scriptPath, 'process.stdout.write("{\\"ok\\":true}");\n');
    const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Missing script returns false and does not create hooks.json.
      expect(
        ensureAgyHooks({
          homeDir: home,
          nodePath: process.execPath,
          scriptPath: path.join(home, 'missing.js'),
          sea: false,
          platform: 'linux',
        }),
      ).toBe(false);
      expect(fs.existsSync(hooksPath)).toBe(false);
      expect(warn).toHaveBeenCalled();

      expect(
        ensureAgyHooks({ homeDir: home, nodePath: process.execPath, scriptPath, sea: false, platform: 'linux' }),
      ).toBe(true);
      const created = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      const cmd = created[AGY_HOOK_KEY].PreToolUse[0].hooks[0].command as string;
      expect(created[AGY_HOOK_KEY].PreToolUse[0]).toMatchObject({
        matcher: 'ask_question|ask_user_question',
        hooks: [{ type: 'command', timeout: 3600 }],
      });
      // Guarded POSIX command returns {} when env vars are missing.
      expect(execFileSync('sh', ['-c', cmd], { encoding: 'utf8', env: { PATH: process.env.PATH } })).toBe('{}');
      // Guarded POSIX command runs script when env vars are present and script exists.
      expect(
        execFileSync('sh', ['-c', cmd], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, TILLR_HOOK_URL: 'http://127.0.0.1/h', TILLR_HOOK_TOKEN: 't' },
        }),
      ).toBe('{"ok":true}');

      // Idempotent second call skips write.
      expect(
        ensureAgyHooks({ homeDir: home, nodePath: process.execPath, scriptPath, sea: false, platform: 'linux' }),
      ).toBe(false);

      // Guarded POSIX command returns {} if script is later deleted.
      fs.unlinkSync(scriptPath);
      expect(
        execFileSync('sh', ['-c', cmd], {
          encoding: 'utf8',
          env: { PATH: process.env.PATH, TILLR_HOOK_URL: 'http://127.0.0.1/h', TILLR_HOOK_TOKEN: 't' },
        }),
      ).toBe('{}');
      fs.writeFileSync(scriptPath, 'process.stdout.write("{\\"ok\\":true}");\n');

      // Preserves unrelated top-level keys and existing file mode.
      fs.writeFileSync(hooksPath, JSON.stringify({ other: { enabled: true } }), { mode: 0o644 });
      fs.chmodSync(hooksPath, 0o644);
      expect(
        ensureAgyHooks({ homeDir: home, nodePath: process.execPath, scriptPath, sea: false, platform: 'linux' }),
      ).toBe(true);
      const merged = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      expect(merged.other).toEqual({ enabled: true });
      expect(merged[AGY_HOOK_KEY]).toBeDefined();
      expect(fs.statSync(hooksPath).mode & 0o777).toBe(0o644);

      // removeAgyHooks deletes only AGY_HOOK_KEY and preserves file mode.
      expect(removeAgyHooks(home)).toBe(true);
      expect(JSON.parse(fs.readFileSync(hooksPath, 'utf8'))).toEqual({ other: { enabled: true } });
      expect(fs.statSync(hooksPath).mode & 0o777).toBe(0o644);
      expect(removeAgyHooks(home)).toBe(false);

      // Refuses to overwrite malformed JSON.
      fs.writeFileSync(hooksPath, '{not valid json');
      expect(
        ensureAgyHooks({ homeDir: home, nodePath: process.execPath, scriptPath, sea: false, platform: 'linux' }),
      ).toBe(false);
      expect(removeAgyHooks(home)).toBe(false);
      expect(fs.readFileSync(hooksPath, 'utf8')).toBe('{not valid json');

      // Refuses to overwrite non-object JSON.
      fs.writeFileSync(hooksPath, '[]');
      expect(
        ensureAgyHooks({ homeDir: home, nodePath: process.execPath, scriptPath, sea: false, platform: 'linux' }),
      ).toBe(false);
      expect(removeAgyHooks(home)).toBe(false);
      expect(fs.readFileSync(hooksPath, 'utf8')).toBe('[]');
    } finally {
      warn.mockRestore();
    }
  });

  it('generates SEA binary agy-hook command on POSIX and Windows', () => {
    const home = makeTempHome();
    const bin = path.join(home, 'tillr-daemon');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "{\\"sea\\":true}"\n', { mode: 0o755 });
    const hooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    expect(ensureAgyHooks({ homeDir: home, nodePath: bin, sea: true, platform: 'linux' })).toBe(true);
    const posixCmd = JSON.parse(fs.readFileSync(hooksPath, 'utf8'))[AGY_HOOK_KEY].PreToolUse[0].hooks[0].command as string;
    expect(posixCmd).toContain('agy-hook');
    expect(execFileSync('sh', ['-c', posixCmd], { encoding: 'utf8', env: { PATH: process.env.PATH } })).toBe('{}');
    expect(
      execFileSync('sh', ['-c', posixCmd], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, TILLR_HOOK_URL: 'http://127.0.0.1/h', TILLR_HOOK_TOKEN: 't' },
      }),
    ).toBe('{"sea":true}');

    expect(ensureAgyHooks({ homeDir: home, nodePath: bin, sea: true, platform: 'win32' })).toBe(true);
    const winCmd = JSON.parse(fs.readFileSync(hooksPath, 'utf8'))[AGY_HOOK_KEY].PreToolUse[0].hooks[0].command as string;
    expect(winCmd).toBe(`${JSON.stringify(bin)} agy-hook`);
  });
});
