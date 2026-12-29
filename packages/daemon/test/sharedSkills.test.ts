import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentType, ExtensionItem } from '@tillr/shared';
import { ClaudeAdapter } from '../src/adapters/claudeAdapter.js';
import { CodexAdapter } from '../src/adapters/codexAdapter.js';
import { CopilotAdapter } from '../src/adapters/copilotAdapter.js';
import { GrokAdapter } from '../src/adapters/grokAdapter.js';
import { KimiAdapter } from '../src/adapters/kimiAdapter.js';
import { MistralAdapter } from '../src/adapters/mistralAdapter.js';
import { AgyAdapter } from '../src/adapters/agyAdapter.js';
import { listExtensions, toggleExtension } from '../src/extensions.js';
import { MAX_READ_BYTES } from '../src/native/fsTools.js';
import { NativeAdapter } from '../src/native/nativeAdapter.js';
import type { ModelProvider, ToolSpec } from '../src/native/modelProvider.js';
import { MAX_SKILL_DESCRIPTION_CHARS, skillToolExecutor } from '../src/native/skillTool.js';
import { discoverSharedSkills, linkClaudeSkills, parseSkillEngines, sharedSkillState, skillSnapshot } from '../src/sharedSkills.js';

const ALL: AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];
const posix = process.platform !== 'win32';
const tmpDirs: string[] = [];

function makeHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-skills-test-')));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function skill(root: string, dir: string, name = dir, engines?: string, body = 'BODY'): string {
  const folder = path.join(root, dir);
  fs.mkdirSync(folder, { recursive: true });
  const metadata = engines ? `metadata:\n  tillr-engines: ${engines}\n` : '';
  fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: About ${name}\n${metadata}---\n${body}\n`);
  return folder;
}
const shared = (home: string) => path.join(home, '.agents', 'skills');
const claudeDir = (home: string) => path.join(home, '.claude', 'skills');

/** `gemini` and `claude` are never spawned: gemini is injected, claude plugin listing fails to empty. */
const catalog = async (agent: AgentType, home: string, gemini = ''): Promise<ExtensionItem[]> => {
  const res = await listExtensions(agent, home, { PATH: '' }, {
    includeSkills: true,
    runGemini: async () => ({ stdout: gemini }),
  });
  return res.skills!;
};

describe('discovery', () => {
  it('finds directories and symlinked directories, skipping broken ones and duplicate names', () => {
    const home = makeHome();
    const outside = makeHome();
    skill(shared(home), 'b-dir', 'dup');
    skill(shared(home), 'a-dir', 'dup');
    skill(outside, 'linked');
    fs.symlinkSync(path.join(outside, 'linked'), path.join(shared(home), 'linked'), 'junction');
    fs.symlinkSync(path.join(outside, 'gone'), path.join(shared(home), 'broken'), 'junction');
    fs.mkdirSync(path.join(shared(home), 'no-skill-md'));
    fs.mkdirSync(path.join(shared(home), 'dir-skill-md', 'SKILL.md'), { recursive: true });
    const found = discoverSharedSkills(home);
    expect(found.map((s) => [s.name, s.dirName])).toEqual([['dup', 'a-dir'], ['linked', 'linked']]);
    expect(found[1].realPath).toBe(path.join(outside, 'linked'));
  });

  it('reads tillr-engines from metadata, defaulting to every engine', () => {
    const fm = (v: string) => `---\nname: x\nmetadata:\n  other: 1\n  tillr-engines: ${v}\n---\n`;
    expect(parseSkillEngines(fm('claude, native'))).toEqual(['claude', 'native']);
    expect(parseSkillEngines(fm('codex kimi'))).toEqual(['codex', 'kimi']);
    expect(parseSkillEngines(fm('["agy", \'copilot\']'))).toEqual(['agy', 'copilot']);
    expect(parseSkillEngines(fm('\n    - claude\n    # why\n    - "native" # codex'))).toEqual(['claude', 'native']);
    expect(parseSkillEngines(fm('# only these\n  - kimi\n  another: codex'))).toEqual(['kimi']);
    expect(parseSkillEngines(fm('nonsense'))).toHaveLength(ALL.length);
    expect(parseSkillEngines('---\nname: x\n---\n')).toHaveLength(ALL.length);
    expect(parseSkillEngines('---\ntillr-engines: claude\n---\n')).toHaveLength(ALL.length);
  });
});

describe('claude links', () => {
  it('links compatible skills once and leaves incompatible ones out', () => {
    const home = makeHome();
    skill(shared(home), 'one');
    skill(shared(home), 'other', 'other', 'codex');
    expect(linkClaudeSkills(home).size).toBe(0);
    expect(fs.readdirSync(claudeDir(home))).toEqual(['one']);
    expect(fs.readlinkSync(path.join(claudeDir(home), 'one')).replace(/[\\/]$/, '')).toBe(path.join(shared(home), 'one'));
    expect(linkClaudeSkills(home).size).toBe(0);
    expect(fs.readdirSync(claudeDir(home))).toEqual(['one']);
  });

  it('creates nothing without shared skills', () => {
    const home = makeHome();
    linkClaudeSkills(home);
    fs.mkdirSync(shared(home), { recursive: true });
    linkClaudeSkills(home);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  });

  it('accepts an existing link under another name and a whole-folder link', () => {
    const home = makeHome();
    skill(shared(home), 'one');
    fs.mkdirSync(claudeDir(home), { recursive: true });
    fs.symlinkSync(path.join(shared(home), 'one'), path.join(claudeDir(home), 'alias'), 'junction');
    linkClaudeSkills(home);
    expect(fs.readdirSync(claudeDir(home))).toEqual(['alias']);

    const whole = makeHome();
    skill(shared(whole), 'one');
    fs.mkdirSync(path.join(whole, '.claude'));
    fs.symlinkSync(shared(whole), claudeDir(whole), 'junction');
    linkClaudeSkills(whole);
    expect(fs.readdirSync(shared(whole))).toEqual(['one']);
  });

  it('never touches conflicting entries', () => {
    const home = makeHome();
    skill(shared(home), 'same-dir', 'a');
    skill(shared(home), 'x', 'same-name');
    skill(claudeDir(home), 'same-dir', 'unrelated', undefined, 'MINE');
    skill(claudeDir(home), 'y', 'same-name', undefined, 'MINE TOO');
    const files = ['same-dir', 'y'].map((d) => path.join(claudeDir(home), d, 'SKILL.md'));
    const before = files.map((f) => fs.readFileSync(f));
    linkClaudeSkills(home);
    expect(fs.readdirSync(claudeDir(home)).sort()).toEqual(['same-dir', 'y']);
    files.forEach((f, i) => expect(fs.readFileSync(f).equals(before[i])).toBe(true));
  });

  it('returns failures instead of throwing', () => {
    const home = makeHome();
    skill(shared(home), 'one');
    fs.writeFileSync(path.join(home, '.claude'), 'a file');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(linkClaudeSkills(home).get('one')).toBeTruthy();
    warn.mockRestore();
  });

  it.skipIf(!posix)('runs before a claude spawn unless skills are off', () => {
    for (const [opts, linked] of [[{}, true], [{ disableSkills: true }, false], [{ safeMode: true }, false]] as const) {
      const home = makeHome();
      skill(shared(home), 'one');
      const proc = new ClaudeAdapter(() => ({}), home).spawn({ cwd: home, binary: '/bin/true', ...opts });
      expect(fs.existsSync(path.join(claudeDir(home), 'one'))).toBe(linked);
      proc.kill();
    }
  });
});

describe('catalog', () => {
  it('lists shared skills for every engine', async () => {
    const home = makeHome();
    skill(shared(home), 'one');
    for (const agent of ALL) {
      const items = await catalog(agent, home);
      expect(items, agent).toHaveLength(1);
      expect(items[0]).toMatchObject({ id: 'one', source: 'tillr', origin: '~/.agents/skills', enabled: true });
      expect(items[0].toggleable, agent).toBe(agent === 'claude');
      expect(items[0].inactive).toBeUndefined();
    }
  });

  it('keeps the claude skillOverrides toggle for linked skills', async () => {
    const home = makeHome();
    skill(shared(home), 'one');
    await catalog('claude', home);
    const res = await toggleExtension({ agent: 'claude', kind: 'skill', id: 'one', enabled: false }, home, { PATH: '' });
    expect(res.skills).toEqual([expect.objectContaining({ id: 'one', enabled: false, toggleable: true })]);
  });

  it('marks incompatible skills inactive with an honest reason', async () => {
    const home = makeHome();
    skill(shared(home), 'one', 'one', 'agy');
    for (const agent of ALL.filter((a) => a !== 'agy')) {
      const [item] = await catalog(agent, home);
      expect(item, agent).toMatchObject({ inactive: true });
      const enforced = agent === 'claude' || agent === 'native';
      expect(item.inactiveReason!.includes('still loads it'), agent).toBe(!enforced);
    }
  });

  it('adds a shared: item next to a conflicting engine skill', async () => {
    const folders: Array<[AgentType, string]> = [
      ['codex', '.codex/skills'],
      ['copilot', '.copilot/skills'],
      ['kimi', '.kimi-code/skills'],
      ['grok', '.grok/skills'],
      ['mistral', '.vibe/skills'],
      ['opencode', '.config/opencode/skills'],
      ['opencode', '.claude/skills'],
      ['claude', '.claude/skills'],
    ];
    for (const [agent, folder] of folders) {
      const home = makeHome();
      skill(shared(home), 'one');
      skill(path.join(home, folder), 'one', 'one', undefined, 'DIFFERENT');
      const items = await catalog(agent, home);
      const extra = items.find((i) => i.id === 'shared:one')!;
      expect(extra, folder).toMatchObject({ enabled: false, inactive: true, toggleable: false });
      expect(extra.inactiveReason).toContain('conflict');
      expect(items).toHaveLength(agent === 'claude' ? 2 : 1);
    }
  });

  it('honors VIBE_HOME for mistral skill conflicts and falls back to ~/.vibe when empty', async () => {
    const home = makeHome();
    const customVibe = makeHome();
    skill(shared(home), 'one');
    skill(path.join(home, '.vibe', 'skills'), 'one', 'one', undefined, 'DEFAULT');
    const [defaultClash] = (await listExtensions('mistral', home, { VIBE_HOME: '   ' }, { includeSkills: true })).skills!;
    expect(defaultClash).toMatchObject({ id: 'shared:one', inactive: true });
    expect(defaultClash.inactiveReason).toContain('~/.vibe/skills');

    const [noClash] = (await listExtensions('mistral', home, { VIBE_HOME: customVibe }, { includeSkills: true })).skills!;
    expect(noClash).toMatchObject({ id: 'one', enabled: true });
    expect(noClash.inactive).toBeUndefined();

    skill(path.join(customVibe, 'skills'), 'one', 'one', undefined, 'CUSTOM');
    const [customClash] = (await listExtensions('mistral', home, { VIBE_HOME: customVibe }, { includeSkills: true })).skills!;
    expect(customClash).toMatchObject({ id: 'shared:one', inactive: true });
    expect(customClash.inactiveReason).toContain(path.join(customVibe, 'skills'));

    const snap = skillSnapshot(home, { VIBE_HOME: customVibe });
    expect(sharedSkillState('mistral', snap.skills()[0], false, snap)).toEqual({
      active: false,
      reason: `mistral has a different skill with this name in ${path.join(customVibe, 'skills')}.`,
    });
  });

  it('does not treat a claude link to the same skill as an opencode conflict', async () => {
    const home = makeHome();
    skill(shared(home), 'one');
    linkClaudeSkills(home);
    expect((await catalog('opencode', home)).map((i) => i.id)).toEqual(['one']);
  });

  it('merges with the gemini list, the engine skill winning', async () => {
    const home = makeHome();
    skill(shared(home), 'one');
    skill(shared(home), 'two');
    const list =
      `one [Disabled]\n  Location:    ${home}/.agents/skills/one/SKILL.md\n` +
      `two [Enabled]\n  Location:    ${home}/.gemini/skills/two/SKILL.md\n`;
    const items = await catalog('agy', home, list);
    expect(items.map((i) => i.id).sort()).toEqual(['one', 'shared:two', 'two']);
    expect(items.find((i) => i.id === 'one')).toMatchObject({ source: 'tillr', enabled: false });
    expect(items.find((i) => i.id === 'two')).toMatchObject({ source: 'native', origin: '~/.gemini/skills/two' });
  });
});

describe('native skill tool', () => {
  const host = (denied?: RegExp) => ({
    authorizeTool: vi.fn(),
    checkPolicy: vi.fn((_s: string, _t: string, a: unknown) =>
      denied?.test((a as { file_path: string }).file_path) ? ('deny' as const) : ('ask' as const),
    ),
  });
  const signal = new AbortController().signal;

  it('advertises names only and reads bodies on call', async () => {
    const home = makeHome();
    const dir = skill(shared(home), 'one');
    skill(shared(home), 'hidden', 'hidden', 'codex');
    const tool = skillToolExecutor(host(), 's', home)!;
    const [spec] = tool.specs();
    expect(spec.name).toBe('skill');
    expect(spec.description).toContain('one: About one');
    expect(spec.description).not.toMatch(/BODY|hidden/);
    fs.appendFileSync(path.join(dir, 'SKILL.md'), 'ADDED LATER');
    const res = await tool.call('skill', { name: 'one' }, signal);
    expect(res.isError).toBe(false);
    expect(res.output).toContain(`Skill directory: ${dir}`);
    expect(res.output).toContain('ADDED LATER');
    expect((await tool.call('skill', { name: 'hidden' }, signal)).output).toContain('Available: one');
  });

  it('bounds the description', () => {
    const home = makeHome();
    for (let i = 0; i < 100; i++) skill(shared(home), `skill-${i}`, `skill-${i}-${'x'.repeat(60)}`);
    const { description } = skillToolExecutor(host(), 's', home)!.specs()[0];
    expect(description.length).toBeLessThan(MAX_SKILL_DESCRIPTION_CHARS + 50);
    expect(description).toContain('more not listed');
  });

  it.skipIf(!posix)('contains every read inside the real skill directory', async () => {
    const home = makeHome();
    const outside = makeHome();
    const dir = skill(outside, 'one');
    fs.mkdirSync(shared(home), { recursive: true });
    fs.symlinkSync(dir, path.join(shared(home), 'one'));
    fs.writeFileSync(path.join(outside, 'secret'), 'SECRET');
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'FINE');
    fs.symlinkSync(path.join(outside, 'secret'), path.join(dir, 'escape'));
    fs.symlinkSync(outside, path.join(dir, 'escape-dir'));
    fs.writeFileSync(path.join(dir, 'big'), 'a'.repeat(MAX_READ_BYTES + 1));
    execFileSync('mkfifo', [path.join(dir, 'fifo')]);
    const tool = skillToolExecutor(host(), 's', home)!;
    expect((await tool.call('skill', { name: 'one', file: 'ok.txt' }, signal)).output).toContain('FINE');
    for (const file of ['../secret', path.join(dir, 'ok.txt'), 'escape', 'escape-dir/secret', '.', 'fifo', 'big', 'nope']) {
      const res = await tool.call('skill', { name: 'one', file }, signal);
      expect(res.isError, file).toBe(true);
      expect(res.output).not.toContain('SECRET');
    }
    fs.rmSync(path.join(dir, 'SKILL.md'));
    fs.symlinkSync(path.join(outside, 'secret'), path.join(dir, 'SKILL.md'));
    const res = await tool.call('skill', { name: 'one' }, signal);
    expect(res.isError).toBe(true);
    expect(res.output).not.toContain('SECRET');
  });

  it('refuses what the policy denies, without prompting', async () => {
    const home = makeHome();
    skill(shared(home), 'one');
    const fake = host(/SKILL\.md$/);
    const res = await skillToolExecutor(fake, 's', home)!.call('skill', { name: 'one' }, signal);
    expect(res).toMatchObject({ isError: true, output: expect.stringContaining('denied') });
    expect(fake.authorizeTool).not.toHaveBeenCalled();
  });

  it('is offered by the native adapter only with skills enabled', async () => {
    const offered = async (home: string, opts: { disableSkills?: boolean; safeMode?: boolean }) => {
      let tools: ToolSpec[] | undefined;
      let called = false;
      const provider: ModelProvider = {
        id: 'fake',
        async *stream(req) {
          tools = req.tools;
          called = true;
          yield { type: 'done', stopReason: 'end' };
        },
      };
      const proc = new NativeAdapter(
        () => ({}),
        () => ({ ...host(), listToolSpecs: () => [] }) as never,
        () => provider,
        undefined,
        undefined,
        home,
      ).spawn({ cwd: home, billingMode: 'local', tillrMcp: { sessionId: 's', url: '', token: '' }, ...opts });
      proc.sendUserMessage('hi');
      await vi.waitFor(() => expect(called).toBe(true));
      proc.kill();
      return (tools ?? []).some((t) => t.name === 'skill');
    };
    const home = makeHome();
    expect(await offered(home, {})).toBe(false);
    skill(shared(home), 'one');
    expect(await offered(home, {})).toBe(true);
    expect(await offered(home, { disableSkills: true })).toBe(false);
    expect(await offered(home, { safeMode: true })).toBe(false);
  });
});

describe('turning skills off per engine', () => {
  it('passes the codex override on new and resumed turns, before --', () => {
    for (const opts of [{ disableSkills: true }, { safeMode: true, conversationId: 'thr_1' }]) {
      const args = new CodexAdapter().buildArgs({ cwd: '/w', ...opts });
      const i = args.indexOf('skills.include_instructions=false');
      expect(args[i - 1]).toBe('-c');
      expect(i).toBeLessThan(args.indexOf('--'));
    }
    expect(new CodexAdapter().buildArgs({ cwd: '/w' }).join(' ')).not.toContain('include_instructions');
  });

  it('excludes the copilot skill tool', () => {
    expect(CopilotAdapter.acpArgs({ cwd: '/w', safeMode: true })).toContain('--excluded-tools=skill');
    expect(CopilotAdapter.acpArgs({ cwd: '/w', disableSkills: true })).toContain('--excluded-tools=skill');
    expect(CopilotAdapter.acpArgs({ cwd: '/w' })).not.toContain('--excluded-tools=skill');
  });

  it('shows one notice on agy acp and kimi', async () => {
    const fakeChild = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: vi.fn(() => true) });
      let buf = '';
      stdin.on('data', (chunk: Buffer) => {
        const lines = (buf + chunk.toString()).split('\n');
        buf = lines.pop()!;
        for (const line of lines) {
          const msg = JSON.parse(line) as { id: number; method: string };
          const result = msg.method === 'session/new' ? { sessionId: 's1' } : {};
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
        }
      });
      return child as unknown as ChildProcess;
    };
    const home = makeHome();
    const adapters = [
      new KimiAdapter(() => ({ HOME: home }), (() => fakeChild()) as never),
      new GrokAdapter(() => ({ HOME: home }), (() => fakeChild()) as never),
      new MistralAdapter(() => ({ HOME: home }), (() => fakeChild()) as never),
      new AgyAdapter(() => ({ HOME: home }), (() => fakeChild()) as never),
    ];
    for (const adapter of adapters) {
      const proc = adapter.spawn({
        cwd: home,
        binary: 'x',
        disableSkills: true,
        tillrMcp: { sessionId: 's', url: 'http://127.0.0.1/mcp', token: 't' },
      });
      const events: Array<{ type: string; name?: string }> = [];
      proc.onEvent((ev) => events.push(ev as never));
      proc.sendUserMessage('one');
      proc.sendUserMessage('two');
      await vi.waitFor(() => expect(events.filter((e) => e.type === 'turn_complete')).toHaveLength(2));
      expect(events.filter((e) => e.type === 'tool_use' && e.name === 'skills')).toHaveLength(1);
      expect(events.some((e) => e.type === 'error')).toBe(false);
      proc.kill();
    }
  });
});
