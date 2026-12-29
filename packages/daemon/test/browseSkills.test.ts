import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { BrowsePreview, BrowseResponse, ExtensionsCatalog, SharedExtensionsResponse } from '@tillr/shared';
import { type BrowseFetcher, gitBlobSha, githubFetch } from '../src/browseGithub.js';
import { parseReadme, SkillBrowser } from '../src/browseSkills.js';
import type { DaemonConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const CATALOG = 'ComposioHQ/awesome-claude-skills';
const COMMIT = 'a'.repeat(40);

const README = `# Awesome
## Contents
- [Not a skill](./nope/) - ignored
## Skills

### Document Processing

- [docx](https://github.com/anthropics/skills/tree/main/skills/docx) - Edit **Word** docs. *By [@a](https://github.com/a)*
- [Local Tool](./local-tool/) - Does _things_ with [files](https://example.com).
- [Dead](./dead-automation/) - Folder that does not exist.
* [Root Repo](https://github.com/someone/root-skill) – A whole repo.
- [No Skill](https://github.com/someone/empty) - No SKILL.md there.
- [Website](https://example.com/skill) - Elsewhere.
- [Insecure](http://example.com/skill) - Dropped.
- [Script](javascript:alert(1)) - Dropped.

## Getting Started
- [Also not](./local-tool/) - ignored
`;

const SKILL_MD = `---
name: local-tool
description: Local tool.
allowed-tools: Bash, mcp__x__y
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "echo hook"
---

Status: !\`git status\`

\`\`\`!
uname -a
\`\`\`

Set $GITHUB_TOKEN and read process.env.DEBUG_MODE.
`;

type Files = Record<string, string | { content: string; mode?: string; size?: number; served?: string }>;

interface World {
  repos: Record<string, Files>;
  requests: string[];
  status?: number;
  truncated?: boolean;
}

function fetcherFor(world: World): BrowseFetcher {
  return async (href, init) => {
    world.requests.push(href);
    expect(new Headers(init.headers).get('authorization')).toBeNull();
    if (world.status) return new Response('', { status: world.status });
    const url = new URL(href);
    const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    if (url.hostname === 'api.github.com') {
      const [, owner, repo, what] = parts;
      const files = world.repos[`${owner}/${repo}`];
      if (!files) return new Response('', { status: 404 });
      if (what === 'commits') return new Response(COMMIT);
      const tree = Object.entries(files).map(([file, v]) => {
        const f = typeof v === 'string' ? { content: v } : v;
        const data = Buffer.from(f.content);
        return { path: file, type: 'blob', mode: f.mode ?? '100644', sha: gitBlobSha(data), size: f.size ?? data.length };
      });
      const dirs = new Set(Object.keys(files).flatMap((f) => f.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))));
      for (const dir of dirs) tree.push({ path: dir, type: 'tree', mode: '040000', sha: COMMIT, size: 0 });
      return Response.json({ tree, truncated: world.truncated ?? false });
    }
    const [owner, repo, , ...rest] = parts;
    const v = world.repos[`${owner}/${repo}`]?.[rest.join('/')];
    if (v === undefined) return new Response('', { status: 404 });
    const body = typeof v === 'string' ? v : (v.served ?? v.content);
    return new Response(init.method === 'HEAD' ? null : body);
  };
}

function makeWorld(): World {
  return {
    requests: [],
    repos: {
      [CATALOG]: {
        'README.md': README,
        'local-tool/SKILL.md': SKILL_MD,
        'local-tool/scripts/run.sh': { content: '#!/bin/sh\n', mode: '100755' },
        'local-tool/.env.example': 'API_BASE=\n',
        'composio-skills/x-automation/SKILL.md': '---\nname: x-automation\n---\n',
      },
      'anthropics/skills': { 'skills/docx/SKILL.md': '---\nname: Bad Name\ndescription: d\n---\n' },
      'someone/root-skill': { 'SKILL.md': 'no frontmatter', '.github/ci.yml': 'x', '.gitignore': 'x' },
      'someone/empty': { 'README.md': 'x' },
    },
  };
}

let home: string;
let world: World;
let clock: number;
let browser: SkillBrowser;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-browse-'));
  world = makeWorld();
  clock = 1000;
  browser = new SkillBrowser({ fetcher: fetcherFor(world), homeDir: home, now: () => clock });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const idOf = async (name: string) => (await browser.search(name, 0, 50)).items.find((i) => i.name === name)!.id;
const preview = async (name = 'Local Tool') => browser.preview(await idOf(name));
const skillsDir = () => path.join(home, '.agents', 'skills');

describe('githubFetch', () => {
  const api = 'https://api.github.com/x';
  const redirecting = (location: string, seen: string[] = []): BrowseFetcher => async (url) => {
    seen.push(url);
    return new Response(null, { status: 302, headers: { location } });
  };

  it.each([
    'https://example.com/x',
    'http://api.github.com/x',
    'https://api.github.com:8443/x',
    'https://user:pw@api.github.com/x',
  ])('does not follow a redirect to %s', async (location) => {
    const seen: string[] = [];
    await expect(githubFetch(redirecting(location, seen), api)).rejects.toThrow(/unexpected address/);
    expect(seen).toEqual([api]);
  });

  it('gives up after too many redirects and releases their bodies', async () => {
    const seen: string[] = [];
    await expect(githubFetch(redirecting('/again', seen), api)).rejects.toThrow(/Too many redirects/);
    expect(seen).toHaveLength(4);
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => void (cancelled = true) });
    const once: BrowseFetcher = async (url) =>
      url === api ? new Response(body, { status: 302, headers: { location: '/next' } }) : new Response('ok');
    expect(await (await githubFetch(once, api)).text()).toBe('ok');
    expect(cancelled).toBe(true);
  });
});

describe('skill catalog', () => {
  it('reads only the Skills section', () => {
    const entries = parseReadme(README);
    expect(entries.map((e) => e.name)).not.toContain('Not a skill');
    expect(entries).toHaveLength(8);
    expect(entries[0]).toMatchObject({ category: 'Document Processing', summary: 'Edit Word docs. By @a' });
    expect(entries[1]!.summary).toBe('Does things with files.');
  });

  it('probes external entries, drops dead links and appends folders of the repository', async () => {
    const { items, total } = await browser.search('', 0, 50);
    expect(items.map((i) => [i.name, i.installable])).toEqual([
      ['docx', true],
      ['Local Tool', true],
      ['Root Repo', true],
      ['No Skill', false],
      ['Website', false],
      ['x-automation', true],
    ]);
    expect(total).toBe(6);
    expect(items.at(-1)).toMatchObject({ category: 'Composio app automation' });
    expect(items.at(-1)!.summary).toBeUndefined();
    expect(items.filter((i) => i.url.startsWith('https://'))).toHaveLength(6);
  });

  it('pages, searches by all words and marks installed skills', async () => {
    fs.mkdirSync(path.join(skillsDir(), 'docx'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir(), 'docx', 'SKILL.md'), '');
    const page = await browser.search('', 1, 2);
    expect(page.items.map((i) => i.name)).toEqual(['Local Tool', 'Root Repo']);
    expect((await browser.search('word DOCUMENT', 0, 50)).items).toMatchObject([{ name: 'docx', installed: true }]);
    expect((await browser.search('word nothing', 0, 50)).total).toBe(0);
    // A name match ranks above a summary match.
    expect((await browser.search('repo', 0, 50)).items[0]!.name).toBe('Root Repo');
  });

  it('caches, shares one refresh and serves a stale copy on failure', async () => {
    await Promise.all([browser.search('', 0, 1), browser.search('', 0, 1)]);
    const count = world.requests.length;
    expect(world.requests.filter((u) => u.includes('/commits/'))).toHaveLength(1);
    await browser.search('', 0, 1);
    expect(world.requests).toHaveLength(count);
    world.status = 500;
    clock += 7 * 60 * 60_000;
    expect(await browser.search('', 0, 1)).toMatchObject({ stale: true, fetchedAt: 1000 });
    const failed = world.requests.length;
    await browser.search('', 0, 1);
    expect(world.requests).toHaveLength(failed);
    world.status = undefined;
    clock += 6 * 60_000;
    expect((await browser.search('', 0, 1)).stale).toBeUndefined();
  });

  it('treats a truncated catalog tree as a failed refresh', async () => {
    await browser.search('', 0, 1);
    world.truncated = true;
    clock += 7 * 60 * 60_000;
    expect(await browser.search('', 0, 1)).toMatchObject({ stale: true, total: 6 });
    const fresh = new SkillBrowser({ fetcher: fetcherFor(world), homeDir: home });
    await expect(fresh.search('', 0, 1)).rejects.toMatchObject({ status: 502 });
  });

  it('reports the rate limit without a cached copy', async () => {
    world.status = 403;
    await expect(browser.search('', 0, 1)).rejects.toMatchObject({ status: 502, message: /rate limit/ });
  });
});

describe('skill preview', () => {
  it('shows commands, variables and warnings and writes nothing', async () => {
    const p = await preview();
    expect(p).toMatchObject({
      name: 'local-tool',
      summary: 'Local tool.',
      destination: path.join(skillsDir(), 'local-tool'),
      source: { commit: COMMIT, url: `https://github.com/${CATALOG}/tree/${COMMIT}/local-tool` },
    });
    expect(p.previewId).toBeTruthy();
    expect(p.blocked).toBeUndefined();
    expect(p.commands).toEqual(['echo hook', 'git status', 'uname -a']);
    expect(p.variables).toEqual([
      { name: 'API_BASE', secret: false },
      { name: 'DEBUG_MODE', secret: false },
      { name: 'GITHUB_TOKEN', secret: true },
    ]);
    expect(p.warnings.join('\n')).toMatch(/mcp__x__y/);
    expect(p.warnings.join('\n')).toMatch(/1 bundled script/);
    expect(p.files).toContainEqual({ path: 'scripts/run.sh', size: 10, executable: true });
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
  });

  it.each([
    ['flow style', 'hooks: {Stop: [{hooks: [{type: command, command: "rm x"}]}]}'],
    ['alias', 'x: &c rm x\nhooks:\n  Stop:\n    - hooks:\n        - command: *c'],
    ['multi-line', 'hooks:\n  Stop:\n    - hooks:\n        - command: echo\n            rm x'],
    ['escaped key', '"ho\\u006fks":\n  Stop:\n    - hooks:\n        - command: rm x'],
    ['flow frontmatter', '{name: a, hooks: {Stop: rm x}}'],
  ])('never misses hooks it cannot parse (%s)', async (_, yaml) => {
    world.repos[CATALOG]!['local-tool/SKILL.md'] = `---\n${yaml}\n---\n`;
    expect((await preview()).commands.join('\n')).toContain('rm x');
  });

  const run = 'Stop:\n    - hooks:\n        - type: command\n          command: rm x';
  it.each([
    ['duplicate key', `hooks: {}\nhooks:\n  ${run}`],
    ['duplicate quoted key', `hooks: {}\n"hooks":\n  ${run}`],
    ['explicit key', `hooks: {}\n? hooks\n: {Stop: rm x}`],
    ['merge key', `base: &b\n  hooks:\n    ${run.replace(/\n/g, '\n  ')}\n<<: *b`],
    ['multi-line quoted command', 'hooks:\n  Stop:\n    - hooks:\n        - command: "echo\nrm x"'],
    ['duplicate allowed-tools', 'allowed-tools: Read\nallowed-tools: Bash(rm x)'],
    ['flow allowed-tools', '{name: a, allowed-tools: Bash(rm x)}'],
    ['long padding', `hooks: {}\nnote: ${'a'.repeat(5000)}\nhooks:\n  ${run}`],
  ])('shows the whole frontmatter when it is ambiguous (%s)', async (_, yaml) => {
    world.repos[CATALOG]!['local-tool/SKILL.md'] = `---\n${yaml}\n---\n`;
    const p = await preview();
    expect(p.commands.join('\n')).toContain('rm x');
    expect(p.warnings.join('\n')).toMatch(/ambiguous/);
  });

  it('slugs an invalid name and excludes repository metadata', async () => {
    expect(await preview('docx')).toMatchObject({ name: 'docx', warnings: [expect.stringContaining('not valid')] });
    expect((await preview('docx')).warnings[0]).toMatch(/folder is "docx".*"Bad Name"/);
    const root = await preview('Root Repo');
    expect(root.name).toBe('root-skill');
    expect(root.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(root.warnings.join('\n')).toMatch(/no description/);
  });

  it.each<[string, Files, RegExp]>([
    ['traversal', { '../evil': 'x' }, /Unsafe/],
    ['.git segment', { 'a/.git/config': 'x' }, /Unsafe/],
    ['reserved name', { 'con.txt': 'x' }, /Unsafe/],
    ['symlink', { link: { content: 'x', mode: '120000' } }, /symbolic link/],
    ['submodule', { sub: { content: 'x', mode: '160000' } }, /submodule/],
    ['case clash', { 'A/x': 'x', 'a/y': 'y' }, /case/],
    ['oversize', { big: { content: 'x', size: 11 * 1024 * 1024 } }, /Too large/],
  ])('blocks %s before downloading', async (_, extra, reason) => {
    for (const [name, file] of Object.entries(extra)) world.repos[CATALOG]![`local-tool/${name}`] = file;
    const id = await idOf('Local Tool');
    world.requests = [];
    const p = await browser.preview(id);
    expect(p.blocked).toMatch(reason);
    expect(p.previewId).toBeUndefined();
    expect(world.requests.every((u) => u.startsWith('https://api.github.com/'))).toBe(true);
  });

  it('rejects content that does not match the commit or exceeds its size', async () => {
    world.repos[CATALOG]!['local-tool/a'] = { content: 'abc', served: 'abd' };
    await expect(preview()).rejects.toThrow(/does not match/);
    world.repos[CATALOG]!['local-tool/a'] = { content: 'abc', served: 'abcdef' };
    await expect(preview()).rejects.toThrow(/more data/);
  });

  it('only accepts catalog ids', async () => {
    await expect(browser.preview('https://github.com/a/b')).rejects.toMatchObject({ status: 404 });
  });
});

describe('skill install', () => {
  const install = async () => browser.install({ previewId: (await preview()).previewId, confirm: true });

  it('writes the previewed bytes with their exec bit, once', async () => {
    const { previewId } = await preview();
    expect(() => browser.install({ previewId })).toThrow(/confirm/);
    world.repos[CATALOG]!['local-tool/SKILL.md'] = 'changed upstream';
    expect(browser.install({ previewId, confirm: true })).toBe('local-tool');
    const dir = path.join(skillsDir(), 'local-tool');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dir, 'scripts/run.sh')).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(dir, 'SKILL.md')).mode & 0o777).toBe(0o644);
    }
    expect(fs.readdirSync(path.join(home, '.agents'))).toEqual(['skills']);
    expect(() => browser.install({ previewId, confirm: true })).toThrow(/expired/);
    expect((await preview()).blocked).toMatch(/already exists/);
  });

  it('blocks a collision with the name discovery reports for an invalid one', async () => {
    const id = await idOf('docx');
    const { previewId } = await browser.preview(id);
    const other = path.join(skillsDir(), 'other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'SKILL.md'), '---\nname: Bad Name\n---\n');
    expect(() => browser.install({ previewId, confirm: true })).toThrow(/"Bad Name" already exists/);
    expect((await browser.preview(id)).blocked).toMatch(/"Bad Name" already exists/);
  });

  it('returns the listed name and marks the entry installed', async () => {
    world.repos['anthropics/skills']!['skills/docx/SKILL.md'] = '---\nname: word-files\n---\n';
    const { previewId } = await browser.preview(await idOf('docx'));
    expect(browser.install({ previewId, confirm: true })).toBe('word-files');
    expect((await browser.search('docx', 0, 1)).items[0]!.installed).toBe(true);
  });

  it('expires previews', async () => {
    const { previewId } = await preview();
    clock += 16 * 60_000;
    expect(() => browser.install({ previewId, confirm: true })).toThrow(/expired/);
  });

  it('never replaces an existing folder, even an empty one', async () => {
    const { previewId } = await preview();
    fs.mkdirSync(path.join(skillsDir(), 'local-tool'), { recursive: true });
    expect(() => browser.install({ previewId, confirm: true })).toThrow(/already exists/);
    expect(fs.readdirSync(path.join(skillsDir(), 'local-tool'))).toEqual([]);
    expect(fs.readdirSync(path.join(home, '.agents'))).toEqual(['skills']);
  });

  it('keeps only the newest previews', async () => {
    const first = (await preview()).previewId;
    for (let i = 0; i < 8; i++) await preview();
    expect(() => browser.install({ previewId: first, confirm: true })).toThrow(/expired/);
    await expect(install()).resolves.toBe('local-tool');
  });
});

describe('/api/browse', () => {
  let app: FastifyInstance;
  let config: DaemonConfig;
  const headers = { authorization: 'Bearer t' };

  beforeEach(async () => {
    config = { host: '127.0.0.1', port: 0, authToken: 't', projectsRoot: home, disabledSharedSkills: ['local-tool'] };
    app = buildServer({
      config,
      configPath: path.join(home, 'config.json'),
      sessionManager: new SessionManager({} as never, { projectsRoot: home, generalDir: home }),
      extensionsHomeDir: home,
      browseFetcher: fetcherFor(world),
    });
    await app.ready();
  });
  afterEach(() => app.close());

  const get = (url: string) => app.inject({ method: 'GET', url, headers });
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });

  it('requires auth, knows only skills and validates the query', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/browse/skill' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/browse/skill/install', payload: {} })).statusCode).toBe(401);
    expect((await get('/api/browse/plugin')).statusCode).toBe(404);
    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'offset=x', `q=${'a'.repeat(201)}`, 'q=a&q=b']) {
      expect((await get(`/api/browse/skill?${query}`)).statusCode, query).toBe(400);
    }
    expect((await post('/api/browse/skill/install', { previewId: 'x' })).statusCode).toBe(400);
    expect((await post('/api/browse/skill/install', { previewId: 'x', confirm: true })).statusCode).toBe(410);
  });

  it('installs a skill, turns it on and links it for claude', async () => {
    const list = (await get('/api/browse/skill?q=local+tool')).json<BrowseResponse>();
    const p = (await post('/api/browse/skill/preview', { id: list.items[0]!.id })).json<BrowsePreview>();
    const res = await post('/api/browse/skill/install', { previewId: p.previewId, confirm: true });
    expect(res.statusCode).toBe(200);
    expect(res.json<SharedExtensionsResponse>().items.map((i) => i.id)).toContain('local-tool');
    expect(config.disabledSharedSkills).toBeUndefined();
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'local-tool', 'SKILL.md'))).toBe(true);
    for (const agent of ['opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']) {
      const { skills } = (await get(`/api/extensions/catalog?agent=${agent}`)).json<ExtensionsCatalog>();
      expect(skills.filter((s) => s.name === 'local-tool'), agent).toEqual([expect.objectContaining({ shared: true, enabled: true })]);
    }
  });
});
