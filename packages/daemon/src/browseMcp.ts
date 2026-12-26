/**
 * "Browse" for MCP servers: a public list of repositories, matched by repository to the official MCP
 * Registry. Everything read from either is untrusted; installing only writes config, nothing runs.
 */
import { isIP } from 'node:net';
import type { BrowseItem, BrowsePreview, BrowsePreviewVariable, BrowseResponse } from '@tillr/shared';
import { BrowseError, type BrowseFetcher, download, mapLimit, type Origin, rawUrl } from './browseGithub.js';
import { CatalogCache, itemId, literal, parseSection, plain, PreviewStore, searchPage } from './browseList.js';
import { type ManagedMcpConfig, type ManagedMcpServer, REDACTED } from './managedMcp.js';

const LIST = { owner: 'punkpeye', repo: 'awesome-mcp-servers', branch: 'main' };
const SOURCE = { name: 'Awesome MCP Servers', url: `https://github.com/${LIST.owner}/${LIST.repo}` };
const REGISTRY: Origin = { label: 'MCP Registry', hosts: ['registry.modelcontextprotocol.io'] };
const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&limit=100';
const MAX_README_BYTES = 6 * 1024 * 1024;
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 10_000;
const LOOKUP_TTL_MS = 24 * 60 * 60_000;
const CONCURRENCY = 10;
const DEADLINE_MS = 6000;
const MAX_NAMESPACE_PAGES = 3;
const MAX_ITEMS = 50;
const MAX_TEXT = 2000;
const MAX_VALUE = 4096;
const MAX_MATCHES = 2000;
const RESERVED_IDS = new Set(['tillr', 'helm']);

interface RepoRef {
  owner: string;
  repo: string;
  /** Folder of a monorepo the link points to, '' for the root. */
  path: string;
}

interface Entry {
  item: Pick<BrowseItem, 'id' | 'name' | 'summary' | 'category' | 'url' | 'repo'>;
  source?: RepoRef;
}

interface Catalog {
  entries: Entry[];
  fetchedAt: number;
}

type Json = Record<string, unknown>;

interface Match {
  server: Json;
  name: string;
  /** The namespace of the name belongs to the repository owner, as verified by the registry. */
  verified: boolean;
}

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// ---- list ----

function parseRepoLink(link: string): { url: string; source?: RepoRef } | undefined {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  if (url.hostname !== 'github.com' || url.port) return { url: url.href };
  let segments: string[];
  try {
    segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  } catch {
    return { url: url.href };
  }
  const [owner, rawRepo, kind, , ...rest] = segments;
  const repo = rawRepo?.replace(/\.git$/i, '');
  if (!owner || !repo || !/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo) || /^\.*$/.test(repo)) {
    return { url: url.href };
  }
  if (rest.at(-1)?.toLowerCase() === 'readme.md') rest.pop();
  const path = kind === 'tree' || kind === 'blob' ? rest.join('/') : '';
  return { url: url.href, source: { owner, repo, path } };
}

/** Drops badges, images, HTML and the leading emoji flags of a bullet. */
function summaryOf(rest: string): string {
  const bare = rest
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/^(?:#\uFE0F?\u20E3|[^\p{L}\p{N}["'`(*_])+/u, '');
  return plain(bare, 300);
}

/** Bullets of `## Server Implementations`: the other sections list clients, tutorials, frameworks. */
export function parseServerList(markdown: string): Entry[] {
  const seen = new Set<string>();
  const out: Entry[] = [];
  for (const { name, link, rest, category } of parseSection(markdown, /^##\s+Server Implementations\s*$/i)) {
    const parsed = parseRepoLink(link);
    if (!parsed) continue;
    const { url, source } = parsed;
    const key = source ? `${source.owner}/${source.repo}:${source.path}`.toLowerCase() : url;
    if (seen.has(key)) continue;
    seen.add(key);
    const summary = summaryOf(rest);
    const heading = category?.replace(/^[^\p{L}\p{N}]+/u, '');
    out.push({
      item: {
        id: itemId(`mcp:${key}`),
        name,
        url,
        ...(summary ? { summary } : {}),
        ...(heading ? { category: heading } : {}),
        ...(source ? { repo: `${source.owner}/${source.repo}` } : {}),
      },
      ...(source ? { source } : {}),
    });
  }
  return out;
}

// ---- registry matching ----

function repositoryOf(url: unknown): string | undefined {
  try {
    const parsed = new URL(str(url) ?? '');
    if (!['github.com', 'www.github.com'].includes(parsed.hostname)) return undefined;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) return undefined;
    return `${segments[0]}/${segments[1]!.replace(/\.git$/i, '')}`.toLowerCase();
  } catch {
    return undefined;
  }
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const folderOf = (server: Json) => (str(obj(server.repository).subfolder) ?? '').replace(/^\/+|\/+$/g, '').toLowerCase();

/** Verified namespace first, then the name closest to the repository (or folder). */
function pickBest(found: Json[], ref: RepoRef): Match | null {
  const wanted = `${ref.owner}/${ref.repo}`.toLowerCase();
  const folder = ref.path.toLowerCase();
  let pool = found.flatMap((entry) => {
    const server = obj(entry.server);
    const status = obj(obj(entry._meta)['io.modelcontextprotocol.registry/official']).status;
    const ok = str(server.name) && status === 'active' && repositoryOf(obj(server.repository).url) === wanted;
    return ok ? [server] : [];
  });
  if (folder) {
    const exact = pool.filter((s) => folderOf(s) === folder);
    pool = exact.length ? exact : pool.filter((s) => !folderOf(s));
  } else {
    const root = pool.filter((s) => !folderOf(s));
    if (root.length) pool = root;
  }
  const target = squash(folder.split('/').pop() || ref.repo);
  const ranked = pool.map((server) => {
    const name = str(server.name)!;
    const short = squash(name.slice(name.indexOf('/') + 1));
    const distance = short === target ? 0 : short && (short.includes(target) || target.includes(short)) ? 1 : 2;
    const verified = name.toLowerCase().startsWith(`io.github.${ref.owner.toLowerCase()}/`);
    return { server, name, verified, distance };
  });
  ranked.sort((a, b) => Number(b.verified) - Number(a.verified) || a.distance - b.distance || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const best = ranked[0];
  return best ? { server: best.server, name: best.name, verified: best.verified } : null;
}

async function findServer(fetcher: BrowseFetcher, ref: RepoRef): Promise<Match | null> {
  const namespace = `io.github.${ref.owner}/`;
  for (const search of [namespace, ref.repo, ref.owner]) {
    const found: Json[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < (search === namespace ? MAX_NAMESPACE_PAGES : 1); page++) {
      const url = `${REGISTRY_URL}&search=${encodeURIComponent(search)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body = await download(fetcher, url, MAX_REGISTRY_BYTES, 'application/json', REGISTRY, LOOKUP_TIMEOUT_MS);
      let parsed: Json;
      try {
        parsed = obj(JSON.parse(body.toString('utf8')));
      } catch {
        parsed = {};
      }
      if (!Array.isArray(parsed.servers)) throw new BrowseError(502, 'Unexpected payload from MCP Registry');
      found.push(...arr(parsed.servers));
      cursor = str(obj(parsed.metadata).nextCursor);
      if (!cursor) break;
    }
    const best = pickBest(found, ref);
    if (best) return best;
  }
  return null;
}

// ---- plan: one installable server out of a registry entry ----

/** Fixed text, or a variable with the default of this particular use. */
type Part = string | { ref: string; def?: string };

interface Arg {
  /** Flag name, if any. */
  head: string[];
  value?: Part[];
  secretName: boolean;
}

interface Plan {
  command?: string;
  /** Arguments before the package arguments, fixed. */
  prefix: string[];
  /** OCI image reference; resolved `-e NAME` flags are inserted immediately before it. */
  image?: string;
  args: Arg[];
  url?: Part[];
  env: [string, Part[]][];
  headers: [string, Part[]][];
  variables: Map<string, BrowsePreviewVariable>;
  warnings: string[];
}

class Blocked extends Error {}

const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
const PLACEHOLDER = /\{([A-Za-z0-9_.-]+)\}/g;
const SECRET_NAME = /(api[-_]?key|access[-_]?key|private[-_]?key|[-_]key|token|secret|password|passwd|passphrase|credentials?|authorization|cookie)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Variables that change how programs are found or loaded, or where their traffic goes. */
const DENIED_ENV = new RegExp(
  '^(?:(?:LD_|DYLD_|PYTHON|NPM_|UV_|PIP_|DOCKER_|XDG_|BUN_|TILLR_|HELM_|BASH_FUNC|GIT_CONFIG|SSL_CERT_).*' +
    '|PATH|PATHEXT|HOME|SHELL|ENV|BASH_ENV|ZDOTDIR|SHELLOPTS|BASHOPTS|IFS|PS4|CDPATH|COMSPEC|SYSTEMROOT|WINDIR' +
    '|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|JAVA_TOOL_OPTIONS|GIT_SSH|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_ASKPASS' +
    '|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE' +
    '|OPENSSL_CONF|OPENSSL_ENGINES|OPENSSL_MODULES' +
    '|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$',
  'i',
);
const DENIED_HEADERS = /^(host|content-length|transfer-encoding|connection|upgrade|te|trailer)$/i;

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT || BAD_CHARS.test(value)) {
    throw new Blocked(`Its ${what} cannot be shown safely`);
  }
  return value;
}

const described = (v: unknown) => (typeof v === 'string' ? plain(v, 300) : '');

function declareVariable(plan: Plan, name: string, spec: Json, inherited: Json = {}): { ref: string; def?: string } {
  if (literal(name, 100) !== name || !name) throw new Blocked('Its variable names cannot be shown safely');
  const def = spec.default === undefined ? undefined : text(String(spec.default), 'default values');
  const choices = Array.isArray(spec.choices) ? spec.choices.slice(0, 100).map((c) => text(String(c), 'choices')) : [];
  const description = described(spec.description) || described(inherited.description);
  const previous = plan.variables.get(name);
  const required = !!previous?.required || ((spec.isRequired === true || inherited.isRequired === true) && def === undefined);
  const secret = !!previous?.secret || spec.isSecret === true || inherited.isSecret === true || SECRET_NAME.test(name);
  plan.variables.set(name, {
    ...(description ? { description } : {}),
    ...(def === undefined ? {} : { default: def }),
    ...(choices.length ? { choices } : {}),
    ...previous,
    name,
    required,
    secret,
    editable: true,
  });
  return { ref: name, ...(def === undefined ? {} : { def }) };
}

/** A string with `{variables}`, all of them declared in `variables`. */
function template(plan: Plan, value: string, variables: Json, input: Json): Part[] {
  const out: Part[] = [];
  let last = 0;
  for (const m of value.matchAll(PLACEHOLDER)) {
    const name = m[1]!;
    if (!Object.hasOwn(variables, name)) throw new Blocked(`It refers to an undeclared variable: ${literal(name, 60)}`);
    const spec = obj(variables[name]);
    out.push(value.slice(last, m.index));
    out.push(spec.value === undefined ? declareVariable(plan, name, spec, input) : text(spec.value, 'values'));
    last = m.index + m[0].length;
  }
  out.push(value.slice(last));
  return out.filter((p) => p !== '');
}

/** What an env var, header or argument is filled with: its value, or else something the user types. */
function fill(plan: Plan, input: Json, name: string): Part[] {
  if (input.value !== undefined) return template(plan, text(input.value, 'values'), obj(input.variables), input);
  return [declareVariable(plan, name, input)];
}

function addEnv(plan: Plan, name: string, input: Json): void {
  if (!ENV_NAME.test(name)) throw new Blocked(`Invalid environment variable name: ${literal(name, 60)}`);
  if (DENIED_ENV.test(name)) throw new Blocked(`It sets ${name}, which changes how programs are loaded`);
  const parts = fill(plan, input, name);
  plan.env = [...plan.env.filter(([n]) => n !== name), [name, parts]];
}

function packageArgument(plan: Plan, input: Json, index: number): void {
  const named = input.type === 'named';
  if (!named && input.type !== 'positional') throw new Blocked('It has an argument of an unknown type');
  let flag = '';
  if (named) {
    flag = text(input.name, 'argument names');
    if (!/^--?[A-Za-z0-9][A-Za-z0-9._-]*=?$/.test(flag)) throw new Blocked(`Unsupported argument: ${literal(flag, 60)}`);
  }
  const head = flag ? [flag] : [];
  const secretName = input.isSecret === true || SECRET_NAME.test(flag.replace(/=$/, ''));
  // A named argument that says nothing about a value is a switch.
  const bare = named && !['value', 'default', 'valueHint', 'format', 'choices', 'isRequired', 'variables'].some((k) => input[k] !== undefined);
  if (bare) {
    plan.args.push({ head, secretName: false });
    return;
  }
  const name = flag.replace(/=$/, '') || str(input.valueHint) || `argument_${index + 1}`;
  plan.args.push({ head, value: fill(plan, input, name), secretName });
}

const DEFAULT_REGISTRY: Record<string, string | undefined> = {
  npm: 'https://registry.npmjs.org',
  pypi: 'https://pypi.org',
  oci: 'https://docker.io',
};
const COMMANDS: Record<string, string> = { npm: 'npx', pypi: 'uvx', oci: 'docker' };
const OCI_PART = '[a-z0-9]+(?:(?:\\.|__|_|-+)[a-z0-9]+)*';
const OCI_IMAGE = new RegExp(
  `^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\\d+)?/)?${OCI_PART}(?:/${OCI_PART})*` +
    '(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(@sha256:[0-9a-f]{64})?$',
);

/** `identifier` pinned to one exact version, in the syntax of its runner. */
function packageSpec(type: string, pkg: Json): string {
  const id = str(pkg.identifier) ?? '';
  const version = str(pkg.version) ?? '';
  const invalid = new Blocked(`Its ${type} package name is not valid`);
  const unpinned = new Blocked(`Its ${type} package does not name an exact version`);
  if (!id || id.length > 255) throw invalid;
  if (type === 'npm') {
    if (!/^(@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i.test(id)) throw invalid;
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(version)) throw unpinned;
    return `${id}@${version}`;
  }
  if (type === 'pypi') {
    // `uvx python@x` would start an interpreter.
    if (!/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id) || /^python[0-9.]*$/i.test(id)) throw invalid;
    if (!/^(\d+!)?\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?(\+[a-z0-9]+(\.[a-z0-9]+)*)?$/.test(version)) throw unpinned;
    return `${id}@${version}`;
  }
  const m = OCI_IMAGE.exec(id);
  if (!m) throw invalid;
  const [, tag, digest] = m;
  // Docker treats the first `/`-segment as the registry host when it contains `.` or `:` or equals `localhost`.
  const slash = id.indexOf('/');
  const first = slash > 0 ? id.slice(0, slash) : undefined;
  if (first && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    let host: string;
    try {
      host = new URL(`https://${first}`).hostname;
    } catch {
      throw invalid;
    }
    if (isPrivateHost(host)) throw new Blocked('Its oci image comes from a private or local registry');
  }
  if (!digest && !/^v?\d+\.\d+\.\d+([._-][A-Za-z0-9._-]+)?$/.test(tag ?? '')) throw unpinned;
  return id;
}

const emptyPlan = (): Plan => ({ prefix: [], args: [], env: [], headers: [], variables: new Map(), warnings: [] });

function packagePlan(type: string, pkg: Json): Plan {
  const base = str(pkg.registryBaseUrl)?.replace(/\/+$/, '');
  if (base && base !== DEFAULT_REGISTRY[type]) throw new Blocked(`It downloads from a custom ${type} registry`);
  const plan = emptyPlan();
  const spec = packageSpec(type, pkg);
  plan.command = COMMANDS[type];
  const environment = arr(pkg.environmentVariables);
  const runtime = arr(pkg.runtimeArguments);
  const extra = arr(pkg.packageArguments);
  if (environment.length > MAX_ITEMS || runtime.length > MAX_ITEMS || extra.length > MAX_ITEMS) {
    throw new Blocked('It declares too many arguments or variables');
  }
  for (const env of environment) addEnv(plan, str(env.name) ?? '', env);
  // Anything else given to the runner could weaken isolation or run other code.
  for (const arg of runtime) {
    const word = str(arg.type === 'named' ? arg.name : arg.value) ?? '';
    const alone = arg.type !== 'named' || arg.value === undefined;
    if (alone && ((type === 'oci' && (word === '-i' || word === '--rm')) || (type === 'npm' && word === '-y'))) continue;
    if (type === 'oci' && arg.type === 'named' && (word === '-e' || word === '--env') && typeof arg.value === 'string') {
      const [, name, value] = /^([^=]*)(?:=(.*))?$/s.exec(arg.value) ?? [];
      // `-e NAME=value` becomes `-e NAME` with the value in the environment, where it stays masked.
      if (value !== undefined) addEnv(plan, name!, { ...arg, value });
      else if (!plan.env.some(([n]) => n === name)) {
        const { value: _unused, ...spec } = arg;
        addEnv(plan, name ?? '', spec);
      }
      continue;
    }
    throw new Blocked(`It passes an option to ${plan.command} that tillr does not allow: ${literal(word, 60)}`);
  }
  if (type === 'npm') {
    plan.prefix = ['-y', spec];
  } else if (type === 'pypi') {
    plan.prefix = [spec];
  } else {
    plan.prefix = ['run', '-i', '--rm'];
    plan.image = spec;
  }
  extra.forEach((arg, i) => packageArgument(plan, arg, i));
  // Arguments are stored and listed unmasked.
  const secretArg = plan.args.some(
    (a) => a.secretName || a.value?.some((p) => typeof p !== 'string' && plan.variables.get(p.ref)!.secret),
  );
  if (secretArg) throw new Blocked('It puts a secret on the command line, where tillr cannot hide it');
  return plan;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  if (host.startsWith('[')) {
    // Loopback, unspecified and mapped IPv4 all start with `::`; fc00::/7, fe80::/10, ff00::/8, 64:ff9b::/96.
    return /^\[(::|f[cd]|fe[89a-f]|ff[0-9a-f]{2}:|0*64:0*ff9b:)/.test(host);
  }
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  return !host.includes('.') || /\.(localhost|local|internal|home\.arpa)$/.test(host);
}

function remotePlan(remote: Json): Plan {
  const plan = emptyPlan();
  const raw = text(remote.url, 'URL');
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (!authority) throw new Blocked('Its address is not https');
  if (/[{}]/.test(authority)) throw new Blocked('A variable would choose the host it connects to');
  if (/[@\\]/.test(authority)) throw new Blocked('Its address contains credentials or unusual characters');
  if (/[\s\\]/.test(raw)) throw new Blocked('Its address contains unusual characters');
  let url: URL;
  try {
    url = new URL(raw.replace(PLACEHOLDER, 'x'));
  } catch {
    throw new Blocked('Its address is not valid');
  }
  if (isPrivateHost(url.hostname)) throw new Blocked('It connects to a private or local address');
  const variables = obj(remote.variables);
  plan.url = template(plan, raw, variables, { isRequired: true });
  for (const part of plan.url) {
    if (typeof part === 'string') continue;
    if (part.def === '.' || part.def === '..') {
      throw new Blocked(`It has an invalid default value for ${part.ref}`);
    }
    if (part.def === undefined) plan.variables.get(part.ref)!.required = true;
  }
  const headers = arr(remote.headers);
  if (headers.length > MAX_ITEMS) throw new Blocked('It declares too many headers');
  for (const header of headers) {
    const name = str(header.name) ?? '';
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name) || DENIED_HEADERS.test(name)) {
      throw new Blocked(`Unsupported header: ${literal(name, 60)}`);
    }
    const input = header.variables === undefined ? { ...header, variables } : header;
    plan.headers.push([name, fill(plan, input, name)]);
  }
  // Check after headers so variables upgraded to secret by a header are caught anywhere in the URL.
  for (const part of plan.url) {
    if (typeof part !== 'string' && plan.variables.get(part.ref)!.secret) {
      throw new Blocked('It puts a secret in the address, where tillr cannot hide it');
    }
  }
  return plan;
}

/** The first supported way of running the server, in order of preference. */
function buildPlan(server: Json): { plan: Plan } | { blocked: string } {
  const packages = arr(server.packages);
  const options: (() => Plan)[] = [];
  for (const type of ['npm', 'pypi', 'oci']) {
    for (const pkg of packages) {
      if (pkg.registryType === type && obj(pkg.transport).type === 'stdio') options.push(() => packagePlan(type, pkg));
    }
  }
  for (const remote of arr(server.remotes)) {
    if (remote.type === 'streamable-http') options.push(() => remotePlan(remote));
  }
  let blocked: string | undefined;
  for (const option of options) {
    try {
      return { plan: option() };
    } catch (err) {
      if (!(err instanceof Blocked)) throw err;
      blocked ??= err.message;
    }
  }
  const kinds = [...new Set(packages.map((p) => literal(String(p.registryType), 20)))].join(', ');
  return { blocked: blocked ?? `tillr cannot install this kind of server${kinds ? ` (${kinds})` : ''}` };
}

/** Text of a slot; undefined when it needs a variable that has no value. */
function render(parts: Part[], value: (p: { ref: string; def?: string }) => string | undefined): string | undefined {
  let out = '';
  for (const part of parts) {
    const piece = typeof part === 'string' ? part : value(part);
    if (piece === undefined) return undefined;
    out += piece;
  }
  return out;
}

function buildServerEntry(plan: Plan, values: ReadonlyMap<string, string>, preview = false): ManagedMcpServer {
  const value = (p: { ref: string; def?: string }) =>
    values.get(p.ref) ?? p.def ?? (preview && plan.variables.get(p.ref)!.required ? `{${p.ref}}` : undefined);
  const record = (slots: [string, Part[]][]) => {
    const out = slots.flatMap(([name, parts]) => {
      const text = render(parts, value);
      return text === undefined ? [] : [[name, text] as const];
    });
    return out.length ? Object.fromEntries(out) : undefined;
  };
  if (plan.url) {
    const url = render(plan.url, (p) => {
      const raw = value(p);
      if (raw === undefined) return undefined;
      if (preview && raw === `{${p.ref}}`) return raw;
      // Neither can be encoded: they would move up the path.
      if (raw === '.' || raw === '..') throw new BrowseError(400, `Invalid value for ${p.ref}`);
      return encodeURIComponent(raw);
    })!;
    const headers = record(plan.headers);
    return { type: 'http', url, ...(headers ? { headers } : {}) };
  }
  const env = record(plan.env);
  const args = [...plan.prefix];
  if (plan.image) {
    // Emit `-e NAME` only when present in `env`; bare `-e NAME` forwards the host process env var.
    if (env) for (const name of Object.keys(env)) args.push('-e', name);
    args.push(plan.image);
  }
  for (const arg of plan.args) {
    if (!arg.value) {
      args.push(...arg.head);
      continue;
    }
    const text = render(arg.value, value);
    if (text === undefined) continue;
    if (arg.head[0]?.endsWith('=')) args.push(arg.head[0] + text);
    else args.push(...arg.head, text);
  }
  return { type: 'stdio', command: plan.command!, args, ...(env ? { env } : {}) };
}

const shellQuote = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Variables of the plan, plus the values the publisher fixed, which the user should see too. */
function listVariables(plan: Plan): { variables: BrowsePreviewVariable[]; fixed: string[] } {
  const variables = [...plan.variables.values()];
  const fixed: string[] = [];
  for (const [name, parts] of [...plan.env, ...plan.headers]) {
    if (!parts.every((p) => typeof p === 'string')) continue;
    const value = parts.join('');
    fixed.push(`Sets ${name} to: ${literal(value, 300)}`);
    if (!plan.variables.has(name)) variables.push({ name, default: value, editable: false });
  }
  return { variables, fixed };
}

function managedId(serverName: string, owner: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/_{2,}/g, '_').slice(0, 64).replace(/^-+|-+$/g, '');
  const short = serverName.slice(serverName.lastIndexOf('/') + 1);
  return clean(/^(mcp|server|mcp[-_]server)$/i.test(short) ? `${owner}-${short}` : short);
}

const taken = (config: ManagedMcpConfig | undefined, id: string) =>
  [config?.common, ...Object.values(config?.engines ?? {})].some((scope) => scope && Object.hasOwn(scope, id));

function checkValues(plan: Plan, raw: unknown): Map<string, string> {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new BrowseError(400, 'values must be an object');
  }
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(obj(raw))) {
    const variable = plan.variables.get(name);
    if (!variable) throw new BrowseError(400, `Unknown variable: ${literal(name, 60)}`);
    if (typeof value !== 'string' || value.length > MAX_VALUE || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) || value === REDACTED) {
      throw new BrowseError(400, `Invalid value for ${name}`);
    }
    if (!value) continue;
    if (variable.choices && !variable.choices.includes(value)) {
      throw new BrowseError(400, `${name} must be one of: ${variable.choices.join(', ')}`);
    }
    out.set(name, value);
  }
  for (const variable of plan.variables.values()) {
    if (variable.required && !out.has(variable.name)) throw new BrowseError(400, `${variable.name} is required`);
  }
  return out;
}

export interface McpBrowserOptions {
  fetcher?: BrowseFetcher;
  now?: () => number;
  /** How long a page waits for registry lookups. */
  deadlineMs?: number;
  /** Maximum cached registry match entries (LRU eviction). */
  maxMatches?: number;
  /** The configured servers, read at call time. */
  servers: () => ManagedMcpConfig | undefined;
}

export class McpBrowser {
  private readonly fetcher: BrowseFetcher;
  private readonly now: () => number;
  private readonly deadlineMs: number;
  private readonly maxMatches: number;
  private readonly servers: McpBrowserOptions['servers'];
  private readonly catalog: CatalogCache<Catalog>;
  private readonly previews: PreviewStore<{ id: string; plan: Plan }>;
  private readonly matches = new Map<string, { match: Match | null; expires: number }>();
  private readonly pending = new Map<string, { promise: Promise<Match | null>; promote?: () => void }>();
  private readonly highQueue: (() => void)[] = [];
  private readonly queue: (() => void)[] = [];
  private running = 0;

  constructor(options: McpBrowserOptions) {
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    this.deadlineMs = options.deadlineMs ?? DEADLINE_MS;
    this.maxMatches = options.maxMatches ?? MAX_MATCHES;
    this.servers = options.servers;
    this.catalog = new CatalogCache(() => this.loadCatalog(), 'MCP server', this.now);
    this.previews = new PreviewStore(this.now);
  }

  private async loadCatalog(): Promise<Catalog> {
    const readme = await download(this.fetcher, rawUrl(LIST.owner, LIST.repo, LIST.branch, 'README.md'), MAX_README_BYTES);
    const entries = parseServerList(readme.toString('utf8'));
    if (!entries.length) throw new BrowseError(502, 'The MCP server catalog came back empty');
    return { entries, fetchedAt: this.now() };
  }

  private key({ owner, repo, path }: RepoRef): string {
    return `${owner}/${repo}:${path}`.toLowerCase();
  }

  private cached(ref: RepoRef): Match | null | undefined {
    const key = this.key(ref);
    const hit = this.matches.get(key);
    if (!hit) return undefined;
    if (hit.expires <= this.now()) {
      this.matches.delete(key);
      return undefined;
    }
    this.matches.delete(key);
    this.matches.set(key, hit);
    return hit.match;
  }

  private setMatch(key: string, match: Match | null): void {
    this.matches.delete(key);
    this.matches.set(key, { match, expires: this.now() + LOOKUP_TTL_MS });
    while (this.matches.size > this.maxMatches) {
      const oldest = this.matches.keys().next().value;
      if (oldest === undefined) break;
      this.matches.delete(oldest);
    }
  }

  /** Cached and shared by concurrent callers; failures are not cached. */
  private lookup(ref: RepoRef, high = false): Promise<Match | null> {
    const hit = this.cached(ref);
    if (hit !== undefined) return Promise.resolve(hit);
    const key = this.key(ref);
    const existing = this.pending.get(key);
    if (existing) {
      if (high) existing.promote?.();
      return existing.promise;
    }
    const entry: { promise?: Promise<Match | null>; promote?: () => void } = {};
    entry.promise = this.limited(
      () => findServer(this.fetcher, ref),
      high,
      (fn) => {
        entry.promote = fn;
      },
    )
      .then((match) => {
        this.setMatch(key, match);
        return match;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, entry as { promise: Promise<Match | null>; promote?: () => void });
    return entry.promise;
  }

  private async limited<T>(
    run: () => Promise<T>,
    high: boolean,
    onQueued?: (promote: (() => void) | undefined) => void,
  ): Promise<T> {
    if (this.running >= CONCURRENCY) {
      await new Promise<void>((resolve) => {
        const target = high ? this.highQueue : this.queue;
        target.push(resolve);
        if (!high && onQueued) {
          onQueued(() => {
            const idx = this.queue.indexOf(resolve);
            if (idx !== -1) {
              this.queue.splice(idx, 1);
              this.highQueue.push(resolve);
            }
          });
        }
      });
      onQueued?.(undefined);
    } else {
      this.running++;
    }
    try {
      return await run();
    } finally {
      const next = this.highQueue.shift() ?? this.queue.shift();
      if (next) next();
      else this.running--;
    }
  }

  /** Looks up the repositories of one page, for at most `deadlineMs`; remaining items are skipped after deadline. */
  private async matchPage(refs: RepoRef[]): Promise<void> {
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, this.deadlineMs);
    });
    const lookups = mapLimit(refs, CONCURRENCY, (ref) => {
      if (expired) return Promise.resolve(null);
      return this.lookup(ref, false).catch(() => null);
    });
    await Promise.race([lookups, timeout]);
    clearTimeout(timer);
  }

  async search(q: string, offset: number, limit: number): Promise<BrowseResponse> {
    const { entries, fetchedAt, stale } = await this.catalog.load();
    const { page, total } = searchPage(entries, q, offset, limit);
    await this.matchPage(page.flatMap((e) => (e.source ? [e.source] : [])));
    const config = this.servers();
    return {
      items: page.map(({ item, source }) => {
        const match = source && this.cached(source);
        const id = source && managedId(match ? match.name : source.path || source.repo, source.owner);
        const validId = !!id && !RESERVED_IDS.has(id);
        const installable = !!match && validId && 'plan' in buildPlan(match.server);
        return { ...item, installable, installed: validId && taken(config, id) };
      }),
      total,
      source: SOURCE,
      fetchedAt,
      ...(stale ? { stale: true } : {}),
    };
  }

  async preview(itemIdentifier: string): Promise<BrowsePreview> {
    const found = (await this.catalog.load()).entries.find((e) => e.item.id === itemIdentifier);
    if (!found) throw new BrowseError(404, 'This server is not in the catalog');
    const { item, source } = found;
    const base: BrowsePreview = {
      kind: 'mcp',
      name: item.name,
      ...(item.summary ? { summary: item.summary } : {}),
      source: { url: item.url, ...(item.repo ? { repo: item.repo } : {}) },
      commands: [],
      files: [],
      variables: [],
      warnings: [],
    };
    if (!source) return { ...base, blocked: 'tillr cannot install this entry: open its page instead.' };
    const match = await this.lookup(source, true);
    if (!match) return { ...base, blocked: 'No server in the official MCP Registry points at this repository.' };

    const { server, verified } = match;
    const serverName = literal(match.name, 200);
    const version = literal(str(server.version) ?? 'unknown', 60);
    const summary = plain(str(server.description) ?? '', 500) || item.summary;
    const id = managedId(match.name, source.owner);
    const warnings: string[] = [];
    if (!verified) {
      warnings.push(`Published in the registry as ${serverName}, which is not verified as the owner of ${item.repo}.`);
    }
    if (source.path && folderOf(server) !== source.path.toLowerCase()) {
      warnings.push(`The registry entry does not say it comes from the folder ${literal(source.path, 200)}.`);
    }
    warnings.push(`From the official MCP Registry: ${serverName}, version ${version}. The registry does not review servers.`);
    const preview: BrowsePreview = { ...base, name: id || item.name, ...(summary ? { summary } : {}), warnings };

    const built = buildPlan(server);
    if ('blocked' in built) return { ...preview, blocked: built.blocked };
    const { plan } = built;
    const entry = buildServerEntry(plan, new Map(), true);
    const { variables, fixed } = listVariables(plan);
    preview.variables = variables;
    if (entry.type === 'http') {
      preview.commands = [entry.url];
      const host = /^https:\/\/([^/?#]*)/i.exec(entry.url)![1]!;
      warnings.push(`Data from your conversations is sent to ${host}, a remote server.`);
    } else {
      preview.commands = [[entry.command, ...(entry.args ?? [])].map(shellQuote).join(' ')];
      warnings.push("The package is downloaded and run on first use, with your user's permissions.");
    }
    warnings.push(...fixed);
    if (!id || RESERVED_IDS.has(id)) return { ...preview, blocked: 'No valid server id can be derived for it.' };
    if (taken(this.servers(), id)) return { ...preview, blocked: `An MCP server named "${id}" already exists` };
    return { previewId: this.previews.add({ id, plan }), ...preview };
  }

  /**
   * Hands the previewed server to `save`. Synchronous, so one preview cannot be installed twice; the
   * preview survives a rejected request.
   */
  install(body: unknown, save: (id: string, server: ManagedMcpServer) => void): void {
    const { previewId, confirm, values } = obj(body);
    if (typeof previewId !== 'string' || !previewId || confirm !== true) {
      throw new BrowseError(400, 'previewId and confirm: true are required');
    }
    const preview = this.previews.get(previewId);
    if (!preview) throw new BrowseError(410, 'This preview has expired: open it again');
    const server = buildServerEntry(preview.plan, checkValues(preview.plan, values));
    if (taken(this.servers(), preview.id)) throw new BrowseError(409, `An MCP server named "${preview.id}" already exists`);
    save(preview.id, server);
    this.previews.delete(previewId);
  }
}
