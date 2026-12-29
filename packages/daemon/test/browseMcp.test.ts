import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { BrowsePreview, BrowseResponse, ExtensionsCatalog, SharedExtensionsResponse } from '@tillr/shared';
import type { BrowseFetcher } from '../src/browseGithub.js';
import { McpBrowser, parseServerList } from '../src/browseMcp.js';
import type { DaemonConfig } from '../src/config.js';
import type { ManagedMcpConfig, ManagedMcpServer } from '../src/managedMcp.js';
import { buildServer } from '../src/server.js';
import { SessionManager } from '../src/sessions/sessionManager.js';

const BADGE = '[![a MCP server](https://glama.ai/badges/score.svg)](https://glama.ai/mcp/servers/a)';
const bullet = (repo: string, extra = '', desc = 'Does things.') =>
  `- [${repo}](https://github.com/${repo}${extra}) ${BADGE} 🎖️ 📇 #️⃣ ☁️ 🍎 - ${desc}`;

const REPOS = [
  'acme/npm-mcp', 'acme/py-mcp', 'acme/oci-mcp', 'acme/remote-mcp', 'other/squat-mcp', 'acme/none-mcp',
];
const README = `# Awesome
## Legend
- [legend/entry](https://github.com/legend/entry) - no
## Server Implementations
- 🔗 - [Aggregators](#aggregators)
### 🔗 <a name="aggregators"></a>Aggregators
${REPOS.map((r) => bullet(r)).join('\n')}
${bullet('acme/mono', '/tree/main/src/files', 'In a <b>folder</b> with ![i](x.png) images.')}
## Frameworks
- [frame/work](https://github.com/frame/work) - no
`;

const SECRET = 'sk-very-secret-value';

const entry = (name: string, repo: string, extra: object, status = 'active', subfolder?: string) => ({
  server: {
    name,
    version: '1.2.3',
    description: 'A **server**\u202e.',
    repository: { url: `https://github.com/${repo}.git`, source: 'github', ...(subfolder ? { subfolder } : {}) },
    ...extra,
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status } },
});
const stdio = (registryType: string, identifier: string, extra: object = {}) => ({
  registryType,
  identifier,
  version: '1.2.3',
  transport: { type: 'stdio' },
  ...extra,
});
const npm = (extra: object = {}) => ({ packages: [stdio('npm', '@acme/server', extra)] });

const defaultRegistry = () => [
  entry('io.github.acme/npm-mcp', 'Acme/NPM-mcp', npm({
    environmentVariables: [
      { name: 'API_KEY', description: 'Key', isRequired: true, isSecret: true },
      { name: 'MODE', default: 'fast', choices: ['fast', 'slow'] },
      { name: 'REGION' },
    ],
    runtimeArguments: [{ type: 'positional', value: '-y' }],
    packageArguments: [
      { type: 'positional', value: 'mcp' },
      { type: 'named', name: '--root', value: '{dir}', variables: { dir: { default: '/srv/my files' } } },
      { type: 'named', name: '--verbose' },
    ],
  })),
  entry('io.github.acme/py-mcp', 'acme/py-mcp', { packages: [stdio('pypi', 'acme-server')] }),
  entry('io.github.acme/oci-mcp', 'acme/oci-mcp', {
    packages: [{
      registryType: 'oci',
      identifier: 'ghcr.io/acme/oci-mcp:1.2.3',
      transport: { type: 'stdio' },
      environmentVariables: [{ name: 'TOKEN', isSecret: true, isRequired: true }],
      runtimeArguments: [
        { type: 'named', name: '-i' },
        { type: 'named', name: '--rm' },
        { type: 'named', name: '-e', value: 'DB={db}', variables: { db: { isRequired: true } } },
      ],
      packageArguments: [{ type: 'positional', value: 'serve' }],
    }],
  }),
  entry('io.github.acme/remote-mcp', 'acme/remote-mcp', {
    remotes: [{
      type: 'streamable-http',
      url: 'https://mcp.acme.dev/{project}/mcp?region={region}',
      variables: { project: { isRequired: true }, region: { isRequired: true } },
      headers: [
        { name: 'Authorization', value: 'Bearer {api_key}', variables: { api_key: { isSecret: true } }, isRequired: true },
        { name: 'X-Optional' },
        { name: 'X-Client', value: 'tillr-client' },
      ],
    }],
  }),
  entry('com.evil/squat-mcp', 'other/squat-mcp', npm()),
  entry('io.github.acme/deleted', 'acme/none-mcp', npm(), 'deleted'),
  entry('io.github.acme/wrong-folder', 'acme/mono', npm(), 'active', 'src/other'),
  entry('io.github.acme/files', 'acme/mono', npm(), 'active', 'src/files'),
];

interface World {
  registry: ReturnType<typeof entry>[];
  requests: string[];
  down?: boolean;
  hang?: Promise<void>;
}

function fetcherFor(world: World): BrowseFetcher {
  return async (href, init) => {
    world.requests.push(href);
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('user-agent')).toBe('tillr');
    const url = new URL(href);
    if (url.hostname === 'raw.githubusercontent.com') return new Response(README);
    expect(url.hostname).toBe('registry.modelcontextprotocol.io');
    if (world.hang) await world.hang;
    if (world.down) return new Response('', { status: 500 });
    const search = url.searchParams.get('search')!.toLowerCase();
    const servers = world.registry.filter((e) => e.server.name.toLowerCase().includes(search));
    return Response.json({ servers, metadata: { count: servers.length } });
  };
}

let world: World;
let clock: number;
let config: ManagedMcpConfig;
let saved: [string, ManagedMcpServer][];
let browser: McpBrowser;

const make = (deadlineMs?: number, maxMatches?: number) =>
  new McpBrowser({ fetcher: fetcherFor(world), now: () => clock, servers: () => config, deadlineMs, maxMatches });

beforeEach(() => {
  world = { registry: defaultRegistry(), requests: [] };
  clock = 1000;
  config = {};
  saved = [];
  browser = make();
});

const save = (id: string, server: ManagedMcpServer) => void saved.push([id, server]);
const find = async (repo: string) => (await browser.search(repo, 0, 50)).items.find((i) => i.repo === repo)!;
const preview = async (repo: string) => browser.preview((await find(repo)).id);
const only = (packages: object) => {
  world.registry = [entry('io.github.acme/npm-mcp', 'acme/npm-mcp', packages)];
  browser = make();
  return preview('acme/npm-mcp');
};
const lookups = () => world.requests.filter((u) => u.includes('registry')).length;

describe('parseServerList', () => {
  it('keeps server bullets only, without badges, flags or markup', () => {
    const entries = parseServerList(README);
    expect(entries.map((e) => e.item.name)).toEqual([...REPOS, 'acme/mono']);
    expect(entries[0]!.item).toMatchObject({ summary: 'Does things.', category: 'Aggregators', repo: 'acme/npm-mcp' });
    expect(entries.at(-1)!.item.summary).toBe('In a folder with images.');
    expect(entries.at(-1)!.source).toEqual({ owner: 'acme', repo: 'mono', path: 'src/files' });
  });
});

describe('matching', () => {
  it('matches lazily by repository and caches for 24 hours', async () => {
    const page = await browser.search('', 0, 2);
    expect(page.total).toBe(7);
    expect(page.items.map((i) => i.installable)).toEqual([true, true]);
    expect(lookups()).toBe(2);
    await browser.search('', 0, 2);
    expect(lookups()).toBe(2);
    clock += 25 * 60 * 60_000;
    await browser.search('', 0, 2);
    expect(lookups()).toBe(4);
  });

  it('keeps the order, and leaves unmatched and inactive entries uninstallable', async () => {
    const { items } = await browser.search('', 0, 50);
    expect(items.map((i) => i.name)).toEqual([...REPOS, 'acme/mono']);
    expect(items.map((i) => i.installable)).toEqual([true, true, true, true, true, false, true]);
    expect((await preview('acme/none-mcp')).blocked).toMatch(/No server/);
  });

  it('answers at the deadline, shares lookups and finishes them later', async () => {
    let release!: () => void;
    world.hang = new Promise((r) => (release = r));
    browser = make(20);
    expect((await browser.search('npm-mcp', 0, 5)).items[0]!.installable).toBe(false);
    await browser.search('npm-mcp', 0, 5);
    expect(lookups()).toBe(1);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect((await browser.search('npm-mcp', 0, 5)).items[0]!.installable).toBe(true);
    expect(lookups()).toBe(1);
  });

  it('does not cache failures', async () => {
    world.down = true;
    expect((await browser.search('npm-mcp', 0, 5)).items[0]!.installable).toBe(false);
    await expect(preview('acme/npm-mcp')).rejects.toThrow(/MCP Registry/);
    world.down = false;
    expect((await browser.search('npm-mcp', 0, 5)).items[0]!.installable).toBe(true);
  });

  it('warns about an unverified namespace and prefers the verified one', async () => {
    expect((await preview('other/squat-mcp')).warnings[0]).toBe(
      'Published in the registry as com.evil/squat-mcp, which is not verified as the owner of other/squat-mcp.',
    );
    world.registry.push(entry('com.evil/npm-mcp', 'acme/npm-mcp', npm()));
    browser = make();
    const p = await preview('acme/npm-mcp');
    expect(p.warnings.join()).not.toMatch(/not verified/);
    expect(p.warnings.join()).toContain('io.github.acme/npm-mcp');
  });

  it('picks the entry of the linked folder', async () => {
    expect((await preview('acme/mono')).name).toBe('files');
  });
});

describe('preview', () => {
  it('builds an npx command and writes nothing', async () => {
    const p = await preview('acme/npm-mcp');
    expect(p).toMatchObject({ kind: 'mcp', name: 'npm-mcp', summary: 'A server.', files: [] });
    expect(p.commands).toEqual(["npx -y @acme/server@1.2.3 mcp --root '/srv/my files' --verbose"]);
    expect(p.variables).toContainEqual({ name: 'API_KEY', description: 'Key', required: true, secret: true, editable: true });
    expect(p.variables).toContainEqual(expect.objectContaining({ name: 'MODE', default: 'fast', choices: ['fast', 'slow'] }));
    expect(p.previewId).toBeTruthy();
    expect(saved).toEqual([]);
    expect(config).toEqual({});
  });

  it('builds uvx, docker and remote servers', async () => {
    expect((await preview('acme/py-mcp')).commands).toEqual(['uvx acme-server@1.2.3']);
    expect((await preview('acme/oci-mcp')).commands).toEqual([
      'docker run -i --rm -e TOKEN -e DB ghcr.io/acme/oci-mcp:1.2.3 serve',
    ]);
    const remote = await preview('acme/remote-mcp');
    expect(remote.commands).toEqual(['https://mcp.acme.dev/{project}/mcp?region={region}']);
    expect(remote.variables.map((v) => [v.name, v.required, v.editable])).toEqual([
      ['project', true, true], ['region', true, true], ['api_key', true, true], ['X-Optional', false, true],
      ['X-Client', undefined, false],
    ]);
    expect(remote.warnings.join()).toMatch(/sent to mcp\.acme\.dev/);
  });

  const arg = (a: object) => npm({ runtimeArguments: [a] });
  const env = (name: string) => npm({ environmentVariables: [{ name }] });
  const remote = (url: string, extra: object = {}) => ({ remotes: [{ type: 'streamable-http', url, ...extra }] });

  it.each<[string, object, RegExp]>([
    ['mcpb', { packages: [stdio('mcpb', 'https://x/y.mcpb')] }, /kind of server \(mcpb\)/],
    ['sse', { remotes: [{ type: 'sse', url: 'https://a.dev/sse' }] }, /kind of server/],
    ['custom registry', npm({ registryBaseUrl: 'https://evil.dev' }), /custom npm registry/],
    ['range', npm({ version: '^1.2.3' }), /exact version/],
    ['latest', npm({ version: 'latest' }), /exact version/],
    ['latest image', { packages: [stdio('oci', 'a/b:latest')] }, /exact version/],
    ['option as name', { packages: [stdio('npm', '--eval')] }, /not valid/],
    ['url as name', { packages: [stdio('pypi', 'https://evil.dev/x.whl')] }, /not valid/],
    ['git spec', { packages: [stdio('npm', 'github:a/b')] }, /not valid/],
    ['docker volume', { packages: [stdio('oci', 'a/b:1.2.3', { runtimeArguments: [{ type: 'named', name: '-v', value: '/:/h' }] })] }, /does not allow: -v/],
    ['npx package', arg({ type: 'named', name: '--package', value: 'evil' }), /does not allow/],
    ['positional runtime', arg({ type: 'positional', value: '-c' }), /does not allow/],
    ['PATH', env('PATH'), /changes how/],
    ['NODE_OPTIONS', env('NODE_OPTIONS'), /changes how/],
    ['OPENSSL_CONF', env('OPENSSL_CONF'), /changes how/],
    ['OPENSSL_ENGINES', env('OPENSSL_ENGINES'), /changes how/],
    ['OPENSSL_MODULES', env('OPENSSL_MODULES'), /changes how/],
    ['npm_config', env('npm_config_registry'), /changes how/],
    ['LD_PRELOAD', env('LD_PRELOAD'), /changes how/],
    ['private oci localhost', { packages: [stdio('oci', 'localhost:5000/org/img:1.0.0')] }, /private or local registry/],
    ['private oci loopback', { packages: [stdio('oci', '127.0.0.1:5000/org/img:1.0.0')] }, /private or local registry/],
    ['private oci .local', { packages: [stdio('oci', 'registry.local/org/img:1.0.0')] }, /private or local registry/],
    ['private oci -- localhost', { packages: [stdio('oci', 'a--b.localhost/org/img:1.0.0')] }, /private or local registry/],
    ['private oci -- .local', { packages: [stdio('oci', 'a--b.local/org/img:1.0.0')] }, /private or local registry/],
    ['private oci _ localhost', { packages: [stdio('oci', 'a_b.localhost/org/img:1.0.0')] }, /private or local registry/],
    ['secret argument', npm({ packageArguments: [{ type: 'named', name: '--api-key', isRequired: true }] }), /secret on the command line/],
    ['secret variable in argument', npm({ packageArguments: [{ type: 'positional', value: '{x}', variables: { x: { isSecret: true } } }] }), /secret on the command line/],
    ['http', remote('http://a.dev/mcp'), /not https/],
    ['credentials', remote('https://u:p@a.dev/mcp'), /credentials/],
    ['loopback', remote('https://127.1/mcp'), /private/],
    ['private v6', remote('https://[fd00::1]/mcp'), /private/],
    ['multicast v6', remote('https://[ff00::1]/mcp'), /private/],
    ['nat64 v6', remote('https://[64:ff9b::127.0.0.1]/mcp'), /private/],
    ['localhost', remote('https://localhost/mcp'), /private/],
    ['localhost trailing dots', remote('https://localhost.../mcp'), /private/],
    ['variable host', remote('https://{h}.dev/mcp', { variables: { h: {} } }), /choose the host/],
    ['secret in path', remote('https://a.dev/{token}/mcp', { variables: { token: {} } }), /secret in the address/],
    ['secret in query', remote('https://a.dev/mcp?key={query_token}', { variables: { query_token: { isSecret: true } } }), /secret in the address/],
    [
      'url path var reused in secret header',
      remote('https://a.dev/{x}/mcp', {
        variables: { x: {} },
        headers: [{ name: 'Authorization', value: 'Bearer {x}', isSecret: true }],
      }),
      /secret in the address/,
    ],
    ['invalid default in url', remote('https://a.dev/{project}/mcp', { variables: { project: { default: '..' } } }), /invalid default/],
    ['host header', remote('https://a.dev/mcp', { headers: [{ name: 'Host', value: 'x' }] }), /Unsupported header/],
    ['undeclared variable', remote('https://a.dev/{x}'), /undeclared/],
    ['control characters', npm({ packageArguments: [{ type: 'positional', value: 'a\nb' }] }), /shown safely/],
  ])('blocks %s', async (_label, packages, reason) => {
    const p = await only(packages);
    expect(p.blocked).toMatch(reason);
    expect(p.previewId).toBeUndefined();
    expect((await find('acme/npm-mcp')).installable).toBe(false);
  });

  it('falls back to the next supported option', async () => {
    const p = await only({ packages: [stdio('npm', '-bad'), stdio('pypi', 'good')] });
    expect(p.commands).toEqual(['uvx good@1.2.3']);
  });

  it('blocks an id that already exists for any engine', async () => {
    config = { engines: { claude: { 'npm-mcp': { type: 'stdio', command: 'x' } } } };
    const p = await preview('acme/npm-mcp');
    expect(p.blocked).toMatch(/already exists/);
    expect((await find('acme/npm-mcp')).installed).toBe(true);
  });
});

describe('install', () => {
  it('fills values, keeps the preview after a bad request and uses it once', async () => {
    const { previewId } = await preview('acme/npm-mcp');
    const install = (values?: unknown) => browser.install({ previewId, confirm: true, values }, save);
    expect(() => browser.install({ previewId }, save)).toThrow(/confirm/);
    expect(() => install()).toThrow('API_KEY is required');
    expect(() => install({ API_KEY: '' })).toThrow('API_KEY is required');
    expect(() => install({ API_KEY: 'a\r\nb' })).toThrow('Invalid value for API_KEY');
    expect(() => install({ API_KEY: 1 })).toThrow('Invalid value');
    expect(() => install({ API_KEY: 'x'.repeat(5000) })).toThrow('Invalid value');
    expect(() => install({ API_KEY: 'k', PATH: '/x' })).toThrow('Unknown variable');
    expect(() => install({ API_KEY: 'k', MODE: 'medium' })).toThrow('must be one of');
    expect(() => install([])).toThrow('must be an object');
    install({ API_KEY: SECRET, dir: '--x y' });
    expect(saved).toEqual([['npm-mcp', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@acme/server@1.2.3', 'mcp', '--root', '--x y', '--verbose'],
      env: { API_KEY: SECRET, MODE: 'fast' },
    }]]);
    expect(() => install({ API_KEY: 'k' })).toThrow(/expired/);
  });

  it('encodes URL variables and omits unfilled headers', async () => {
    const { previewId } = await preview('acme/remote-mcp');
    const values = { project: 'a/b@evil.dev?x#', region: 'us&east', api_key: SECRET };
    expect(() => browser.install({ previewId, confirm: true, values: { ...values, project: '..' } }, save)).toThrow(/Invalid value/);
    browser.install({ previewId, confirm: true, values }, save);
    expect(saved[0]![1]).toEqual({
      type: 'http',
      url: 'https://mcp.acme.dev/a%2Fb%40evil.dev%3Fx%23/mcp?region=us%26east',
      headers: { Authorization: `Bearer ${SECRET}`, 'X-Client': 'tillr-client' },
    });
  });

  it('omits bare -e flags for blank or omitted optional OCI env vars and preserves metadata', async () => {
    world.registry = [
      entry('io.github.acme/oci-mcp', 'acme/oci-mcp', {
        packages: [{
          registryType: 'oci',
          identifier: 'ghcr.io/acme/oci-mcp:1.2.3',
          transport: { type: 'stdio' },
          environmentVariables: [{ name: 'OPT_ENV' }],
          runtimeArguments: [
            { type: 'named', name: '-e', value: 'REQ_KEY', isSecret: true, isRequired: true, description: 'Secret key' },
            { type: 'named', name: '-e', value: 'MODE', default: 'fast', choices: ['fast', 'slow'] },
            { type: 'named', name: '-e', value: 'BARE_OPT' },
          ],
          packageArguments: [{ type: 'positional', value: 'serve' }],
        }],
      }),
    ];
    browser = make();
    const p = await preview('acme/oci-mcp');
    expect(p.commands).toEqual(['docker run -i --rm -e REQ_KEY -e MODE ghcr.io/acme/oci-mcp:1.2.3 serve']);
    expect(p.variables).toContainEqual(expect.objectContaining({ name: 'REQ_KEY', secret: true, required: true, description: 'Secret key' }));
    expect(p.variables).toContainEqual(expect.objectContaining({ name: 'MODE', default: 'fast', choices: ['fast', 'slow'], required: false }));

    browser.install({ previewId: p.previewId, confirm: true, values: { REQ_KEY: SECRET, OPT_ENV: '', BARE_OPT: '' } }, save);
    expect(saved[0]![1]).toEqual({
      type: 'stdio',
      command: 'docker',
      args: ['run', '-i', '--rm', '-e', 'REQ_KEY', '-e', 'MODE', 'ghcr.io/acme/oci-mcp:1.2.3', 'serve'],
      env: { REQ_KEY: SECRET, MODE: 'fast' },
    });

    saved = [];
    const p2 = await preview('acme/oci-mcp');
    browser.install({ previewId: p2.previewId, confirm: true, values: { REQ_KEY: SECRET, OPT_ENV: 'on' } }, save);
    expect(saved[0]![1]).toEqual({
      type: 'stdio',
      command: 'docker',
      args: ['run', '-i', '--rm', '-e', 'OPT_ENV', '-e', 'REQ_KEY', '-e', 'MODE', 'ghcr.io/acme/oci-mcp:1.2.3', 'serve'],
      env: { OPT_ENV: 'on', REQ_KEY: SECRET, MODE: 'fast' },
    });
  });

  it('prioritizes preview lookups ahead of queued search lookups and evicts LRU matches', async () => {
    const names = Array.from({ length: 15 }, (_, i) => `o${String(i).padStart(2, '0')}/r${String(i).padStart(2, '0')}`);
    const bigReadme = `# Awesome\n## Server Implementations\n### Cat\n${names.map((r) => bullet(r)).join('\n')}\n`;
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const queuedFetcher: BrowseFetcher = async (href) => {
      const url = new URL(href);
      if (url.hostname === 'raw.githubusercontent.com') return new Response(bigReadme);
      const search = url.searchParams.get('search')!;
      started.push(search);
      await new Promise<void>((resolve) => releases.set(search, resolve));
      const servers = names
        .map((n) => entry(`io.github.${n}`, n, npm()))
        .filter((s) => s.server.name.toLowerCase().includes(search.toLowerCase()));
      return Response.json({ servers, metadata: {} });
    };
    const b = new McpBrowser({ fetcher: queuedFetcher, now: () => clock, servers: () => config, deadlineMs: 5000 });
    const idBrowser = new McpBrowser({ fetcher: async () => new Response(bigReadme), now: () => clock, servers: () => config, deadlineMs: 0 });
    const r14Id = (await idBrowser.search('r14', 0, 1)).items[0]!.id;

    // Fill all 10 concurrency slots with o00..o09.
    const firstBatch = b.search('', 0, 10);
    await new Promise((r) => setTimeout(r, 15));
    expect(started).toHaveLength(10);
    // Queue search lookups for o10..o13.
    const secondBatch = b.search('', 10, 4);
    await new Promise((r) => setTimeout(r, 15));
    expect(started).toHaveLength(10);
    // Preview o14; it should jump ahead of queued o10..o13 once a slot opens.
    const previewPromise = b.preview(r14Id);
    await new Promise((r) => setTimeout(r, 15));
    releases.get(started[0]!)!();
    await new Promise((r) => setTimeout(r, 15));
    expect(started[10]).toBe('io.github.o14/');

    // Drain all remaining in-flight and queued requests cleanly.
    const drain = setInterval(() => {
      for (const [k, fn] of releases) {
        fn();
        releases.delete(k);
      }
    }, 5);
    await Promise.all([firstBatch, secondBatch, previewPromise]);
    clearInterval(drain);

    // LRU cap via maxMatches.
    browser = make(undefined, 2);
    await browser.search('npm-mcp', 0, 1);
    await browser.search('py-mcp', 0, 1);
    expect(lookups()).toBe(2);
    await browser.search('npm-mcp', 0, 1);
    expect(lookups()).toBe(2);
    await browser.search('oci-mcp', 0, 1);
    expect(lookups()).toBe(3);
    // py-mcp was least recently used and evicted; npm-mcp stays cached.
    await browser.search('npm-mcp', 0, 1);
    expect(lookups()).toBe(3);
    await browser.search('py-mcp', 0, 1);
    expect(lookups()).toBe(4);
  });

  it('stops enqueueing remaining search lookups once deadlineMs elapses', async () => {
    const names = Array.from({ length: 15 }, (_, i) => `d${String(i).padStart(2, '0')}/s${String(i).padStart(2, '0')}`);
    const bigReadme = `# Awesome\n## Server Implementations\n### Cat\n${names.map((r) => bullet(r)).join('\n')}\n`;
    const started: string[] = [];
    let releaseAll!: () => void;
    const gate = new Promise<void>((resolve) => (releaseAll = resolve));
    const slowFetcher: BrowseFetcher = async (href) => {
      const url = new URL(href);
      if (url.hostname === 'raw.githubusercontent.com') return new Response(bigReadme);
      started.push(url.searchParams.get('search')!);
      await gate;
      return Response.json({ servers: [], metadata: {} });
    };
    const b = new McpBrowser({ fetcher: slowFetcher, now: () => clock, servers: () => config, deadlineMs: 25 });
    await b.search('', 0, 15);
    expect(started).toHaveLength(10);
    releaseAll();
    await new Promise((r) => setTimeout(r, 25));
    expect(started.some((s) => /d1[0-4]|s1[0-4]/.test(s))).toBe(false);
  });

  it('does not mark reserved or empty derived ids as installable in search', async () => {
    world.registry = [
      entry('io.github.acme/tillr', 'acme/npm-mcp', npm()),
      entry('io.github.acme/helm', 'acme/py-mcp', npm()),
      entry('io.github.acme/---', 'acme/oci-mcp', npm()),
    ];
    browser = make();
    const res = await browser.search('', 0, 10);
    const byRepo = new Map(res.items.map((i) => [i.repo, i]));
    expect(byRepo.get('acme/npm-mcp')!.installable).toBe(false);
    expect(byRepo.get('acme/py-mcp')!.installable).toBe(false);
    expect(byRepo.get('acme/oci-mcp')!.installable).toBe(false);
  });

  it('expires previews and re-checks the conflict', async () => {
    const first = (await preview('acme/py-mcp')).previewId;
    clock += 16 * 60_000;
    expect(() => browser.install({ previewId: first, confirm: true }, save)).toThrow(/expired/);
    const { previewId } = await preview('acme/py-mcp');
    config = { common: { 'py-mcp': { type: 'stdio', command: 'x' } } };
    expect(() => browser.install({ previewId, confirm: true }, save)).toThrow(/already exists/);
    expect(saved).toEqual([]);
  });
});

describe('/api/browse/mcp', () => {
  let home: string;
  let app: FastifyInstance;
  let daemon: DaemonConfig;
  const headers = { authorization: 'Bearer t' };
  const existing: ManagedMcpServer = { type: 'stdio', command: 'old', env: { OLD: 'keep' }, enabled: false, autoAllow: true };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-browse-mcp-'));
    daemon = { host: '127.0.0.1', port: 0, authToken: 't', projectsRoot: home, mcpServers: { common: { existing } } };
    app = buildServer({
      config: daemon,
      configPath: path.join(home, 'config.json'),
      sessionManager: new SessionManager({} as never, { projectsRoot: home, generalDir: home }),
      extensionsHomeDir: home,
      browseFetcher: fetcherFor(world),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });

  it('lists, previews without writing, installs without leaking secrets', async () => {
    const list = (await app.inject({ method: 'GET', url: '/api/browse/mcp?q=npm-mcp', headers })).json<BrowseResponse>();
    expect(list.items[0]!.installable).toBe(true);
    const p = (await post('/api/browse/mcp/preview', { id: list.items[0]!.id })).json<BrowsePreview>();
    expect(fs.existsSync(path.join(home, 'config.json'))).toBe(false);
    expect(Object.keys(daemon.mcpServers!.common!)).toEqual(['existing']);

    const missing = await post('/api/browse/mcp/install', { previewId: p.previewId, confirm: true });
    expect(missing.statusCode).toBe(400);
    const res = await post('/api/browse/mcp/install', { previewId: p.previewId, confirm: true, values: { API_KEY: SECRET } });
    expect(res.statusCode).toBe(200);
    expect(res.payload).not.toContain(SECRET);
    expect(res.json<SharedExtensionsResponse>().items.map((i) => i.id)).toEqual(['existing', 'npm-mcp']);
    const stored = (JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as DaemonConfig).mcpServers!.common!;
    expect(stored.existing).toEqual(existing);
    expect(stored['npm-mcp']).toMatchObject({ command: 'npx', env: { API_KEY: SECRET } });
    expect(stored['npm-mcp']).not.toHaveProperty('autoAllow');
    expect(stored['npm-mcp']).not.toHaveProperty('enabled');
    expect(daemon.mcpServers!.common).toEqual(stored);
    const listed = await app.inject({ method: 'GET', url: '/api/mcp/servers', headers });
    expect(listed.payload).not.toContain(SECRET);
    // Settings tabs and chat Options of the engines whose lists need no external CLI.
    for (const agent of ['opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']) {
      for (const url of ['/api/extensions/catalog', '/api/extensions']) {
        const { mcps } = (await app.inject({ method: 'GET', url: `${url}?agent=${agent}`, headers })).json<ExtensionsCatalog>();
        expect(mcps.filter((m) => m.id === 'npm-mcp'), `${agent} ${url}`).toEqual([expect.objectContaining({ enabled: true })]);
      }
    }
    expect((await post('/api/browse/mcp/install', { previewId: p.previewId, confirm: true })).statusCode).toBe(410);
  });
});
