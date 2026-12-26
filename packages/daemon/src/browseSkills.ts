/**
 * "Browse" for skills: a public catalog, a preview that downloads one exact commit into memory, and
 * an install that writes those very bytes. Everything read from GitHub is untrusted; nothing runs.
 */
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { BrowseItem, BrowsePreview, BrowsePreviewVariable, BrowseResponse } from '@tillr/shared';
import {
  BrowseError,
  type BrowseFetcher,
  download,
  fetchTree,
  gitBlobSha,
  githubFetch,
  mapLimit,
  rawUrl,
  resolveCommit,
  type TreeEntry,
} from './browseGithub.js';
import {
  discoveredSkillName,
  discoverSharedSkills,
  installSharedSkill,
  isValidSkillName,
  parseSkillFrontmatter,
  sharedSkillExists,
  type SkillFile,
} from './sharedSkills.js';

const OWNER = 'ComposioHQ';
const REPO = 'awesome-claude-skills';
const BRANCH = 'master';
const SOURCE = { name: 'Awesome Claude Skills', url: `https://github.com/${OWNER}/${REPO}` };
const CATALOG_TTL_MS = 6 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const PREVIEW_TTL_MS = 15 * 60_000;
const MAX_PREVIEWS = 8;
const MAX_FILES = 300;
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_README_BYTES = 2 * 1024 * 1024;
const MAX_COMMAND = 4000;
const MAX_FRONTMATTER_SHOWN = 64 * 1024;
const CONCURRENCY = 6;
const PROBE_TIMEOUT_MS = 5000;

interface GithubSource {
  owner: string;
  repo: string;
  ref: string;
  /** Skill folder, '' for the repository root. */
  path: string;
}

interface CatalogEntry {
  item: Omit<BrowseItem, 'installed'>;
  /** Set only for installable entries. */
  source?: GithubSource;
}

interface Catalog {
  entries: CatalogEntry[];
  fetchedAt: number;
}

interface StoredPreview {
  name: string;
  files: SkillFile[];
  expires: number;
}

// Control, zero-width and bidi characters, which could disguise what the user is reading.
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** For text that must stay as written (paths, tool names): one line, no invisible characters. */
function literal(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').replace(UNSAFE_CHARS, '').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Markdown reduced to plain text. */
function plain(text: string, max: number): string {
  const stripped = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/(\*\*|`)/g, '')
    .replace(/(^|[\s(])(__|[*_])([^*_]+)\2(?=$|[\s).,:;])/g, '$1$3');
  return literal(stripped, max);
}

const itemId = (key: string) => createHash('sha256').update(key).digest('base64url').slice(0, 22);

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
}

/** Folder name the entry would be installed as, unless its frontmatter says otherwise. */
const targetName = (source: GithubSource) => slugify(source.path.split('/').pop() || source.repo);

function cleanSegments(segments: string[]): string[] | undefined {
  try {
    const out = segments.filter(Boolean).map((s) => decodeURIComponent(s));
    return out.every((s) => s !== '.' && s !== '..' && !/[/\\\u0000-\u001f\u007f]/.test(s)) ? out : undefined;
  } catch {
    return undefined;
  }
}

type Link =
  | { type: 'local'; path: string }
  | { type: 'github'; source: GithubSource; url: string }
  | { type: 'other'; url: string; repo?: string };

function parseLink(link: string): Link | undefined {
  if (link.startsWith('./')) {
    const segments = cleanSegments(link.slice(2).split(/[?#]/)[0]!.split('/'));
    if (segments?.at(-1) === 'SKILL.md') segments.pop();
    return segments?.length ? { type: 'local', path: segments.join('/') } : undefined;
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  const other: Link = { type: 'other', url: url.href };
  if (url.hostname !== 'github.com' || url.port) return other;
  const segments = cleanSegments(url.pathname.split('/'));
  if (!segments || segments.length < 2) return other;
  const [owner, rawRepo, kind, ref, ...rest] = segments as [string, string, ...string[]];
  const repo = rawRepo.replace(/\.git$/, '');
  if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo) || /^\.*$/.test(repo)) return other;
  other.repo = `${owner}/${repo}`;
  if (!kind) return { type: 'github', source: { owner, repo, ref: 'HEAD', path: '' }, url: url.href };
  if ((kind !== 'tree' && kind !== 'blob') || !ref) return other;
  if (rest.at(-1) === 'SKILL.md') rest.pop();
  else if (kind === 'blob' && /\.[A-Za-z0-9]+$/.test(rest.at(-1) ?? '')) return other;
  if (`${owner}/${repo}`.toLowerCase() === `${OWNER}/${REPO}`.toLowerCase() && rest.length) {
    return { type: 'local', path: rest.join('/') };
  }
  return { type: 'github', source: { owner, repo, ref, path: rest.join('/') }, url: url.href };
}

interface ReadmeEntry {
  name: string;
  link: string;
  summary: string;
  category?: string;
}

/** Bullets of the `## Skills` section, with their `###` heading as category. */
export function parseReadme(markdown: string): ReadmeEntry[] {
  const out: ReadmeEntry[] = [];
  let inSkills = false;
  let fenced = false;
  let category: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^##\s/.test(line)) {
      inSkills = /^##\s+Skills\s*$/i.test(line);
      category = undefined;
    } else if (!inSkills) {
      continue;
    } else if (/^###\s/.test(line)) {
      category = plain(line.slice(3), 80) || undefined;
    } else {
      const m = /^\s*[-*+]\s+(?:\*\*)?\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)(?:\*\*)?\s*(?:[-–—:]\s*)?(.*)$/.exec(line);
      const name = m && plain(m[1]!, 100);
      if (name) out.push({ name, link: m[2]!, summary: plain(m[3]!, 300), ...(category ? { category } : {}) });
    }
  }
  return out;
}

const isFile = (e: TreeEntry) => e.type === 'blob' && (e.mode === '100644' || e.mode === '100755');

async function loadCatalog(fetcher: BrowseFetcher, now: () => number): Promise<Catalog> {
  const sha = await resolveCommit(fetcher, OWNER, REPO, 'HEAD');
  const [{ entries: tree, truncated }, readme] = await Promise.all([
    fetchTree(fetcher, OWNER, REPO, sha),
    download(fetcher, rawUrl(OWNER, REPO, sha, 'README.md'), MAX_README_BYTES),
  ]);
  // A partial tree would silently drop skills.
  if (truncated) throw new BrowseError(502, 'GitHub returned an incomplete list of the skill catalog');
  const skillDirs = tree.filter((e) => isFile(e) && e.path.endsWith('/SKILL.md')).map((e) => e.path.slice(0, -9));
  const hasSkill = new Set(skillDirs);
  const paths = new Set(tree.map((e) => e.path));
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  const probes: { entry: CatalogEntry; source: GithubSource }[] = [];

  const localUrl = (dir: string) => `${SOURCE.url}/tree/${BRANCH}/${dir.split('/').map(encodeURIComponent).join('/')}`;
  const add = (key: string, fields: Omit<BrowseItem, 'id' | 'installed' | 'installable'>, source?: GithubSource) => {
    if (seen.has(key)) return undefined;
    seen.add(key);
    const entry: CatalogEntry = { item: { id: itemId(key), ...fields, installable: !!source }, source };
    out.push(entry);
    return entry;
  };

  for (const { name, link, summary, category } of parseReadme(readme.toString('utf8'))) {
    const parsed = parseLink(link);
    if (!parsed) continue;
    const common = { name, ...(summary ? { summary } : {}), ...(category ? { category } : {}) };
    if (parsed.type === 'local') {
      // A folder the repository does not have would only be a dead link.
      if (!paths.has(parsed.path)) continue;
      const source = hasSkill.has(parsed.path) ? { owner: OWNER, repo: REPO, ref: 'HEAD', path: parsed.path } : undefined;
      add(`local:${parsed.path}`, { ...common, url: localUrl(parsed.path), repo: `${OWNER}/${REPO}` }, source);
    } else if (parsed.type === 'github') {
      const { owner, repo, ref, path: dir } = parsed.source;
      const entry = add(`github:${owner}/${repo}@${ref}:${dir}`.toLowerCase(), { ...common, url: parsed.url, repo: `${owner}/${repo}` });
      if (entry) probes.push({ entry, source: parsed.source });
    } else {
      add(`link:${parsed.url}`, { ...common, url: parsed.url, ...(parsed.repo ? { repo: parsed.repo } : {}) });
    }
  }

  await mapLimit(probes, CONCURRENCY, async ({ entry, source }) => {
    const file = source.path ? `${source.path}/SKILL.md` : 'SKILL.md';
    try {
      const res = await githubFetch(fetcher, rawUrl(source.owner, source.repo, source.ref, file), {
        method: 'HEAD',
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (!res.ok) return;
      entry.source = source;
      entry.item.installable = true;
    } catch {
      // Unreachable: listed as a link only.
    }
  });

  for (const dir of skillDirs.sort()) {
    const name = literal(dir.split('/').pop()!, 100);
    add(
      `local:${dir}`,
      {
        name,
        ...(dir.startsWith('composio-skills/') ? { category: 'Composio app automation' } : {}),
        url: localUrl(dir),
        repo: `${OWNER}/${REPO}`,
      },
      { owner: OWNER, repo: REPO, ref: 'HEAD', path: dir },
    );
  }
  if (out.length === 0) throw new BrowseError(502, 'The skill catalog came back empty');
  return { entries: out, fetchedAt: now() };
}

const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

function isBadPath(file: string): boolean {
  return (
    file.length > 400 ||
    /[\u0000-\u001f\u007f-\u009f\\<>:"|?*]/.test(file) ||
    file.split('/').some(
      (s) =>
        s === '' || s === '.' || s === '..' || Buffer.byteLength(s) > 255 || /[. ]$/.test(s) ||
        /^(\.git|git~1)$/i.test(s) || RESERVED_NAME.test(s),
    )
  );
}

/** Why the selected tree entries cannot be installed, judged before downloading anything. */
function checkTree(files: TreeEntry[]): string | undefined {
  if (files.length > MAX_FILES) return `Too many files (${files.length}, at most ${MAX_FILES})`;
  const spellings = new Map<string, string>();
  const names = new Set<string>();
  let total = 0;
  for (const f of files) {
    const shown = literal(f.path, 120);
    if (f.mode === '120000') return `Contains a symbolic link: ${shown}`;
    if (f.mode === '160000' || f.type === 'commit') return `Contains a git submodule: ${shown}`;
    if (!isFile(f) || !Number.isSafeInteger(f.size) || f.size! < 0) return `Unsupported entry: ${shown}`;
    if (isBadPath(f.path)) return `Unsafe file path: ${shown}`;
    const parts = f.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const lower = prefix.normalize('NFC').toLowerCase();
      if ((spellings.get(lower) ?? prefix) !== prefix) return `Paths differing only by case: ${shown}`;
      spellings.set(lower, prefix);
    }
    if (names.has(f.path)) return `Duplicate path: ${shown}`;
    names.add(f.path);
    total += f.size!;
  }
  if (total > MAX_BYTES) return `Too large (more than ${MAX_BYTES / 1024 / 1024} MB)`;
  return undefined;
}

function splitFrontmatter(text: string): { lines: string[]; unterminated: boolean } {
  const all = text.replace(/^\ufeff/, '').split(/\r\n|\r|\n/);
  if (!/^---\s*$/.test(all[0] ?? '')) return { lines: [], unterminated: false };
  const end = all.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
  return end === -1 ? { lines: all.slice(1), unterminated: true } : { lines: all.slice(1, end), unterminated: false };
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Every top-level occurrence of a frontmatter key: what follows the colon, plus the more indented lines. */
function frontmatterBlocks(lines: string[], key: string): { inline: string; block: string[] }[] {
  const base = Math.min(...lines.filter((l) => l.trim() && !l.trimStart().startsWith('#')).map(indentOf));
  const re = new RegExp(`^(["']?)${key}\\1\\s*:(.*)$`);
  const out: { inline: string; block: string[] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = indentOf(lines[i]!) === base ? re.exec(lines[i]!.slice(base)) : null;
    if (!m) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (l.trim() && !l.trimStart().startsWith('#') && indentOf(l) <= base && !(indentOf(l) === base && /^\s*-(\s|$)/.test(l))) break;
      block.push(l);
    }
    out.push({ inline: m[2]!.trim(), block });
  }
  return out;
}

const QUOTED = /^("(\\.|[^"\\])*"|'(''|[^'])*')$/;

function scalar(value: string): string {
  if (!QUOTED.test(value)) return value;
  if (value.startsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  try {
    return JSON.parse(value) as string;
  } catch {
    return value;
  }
}

// YAML that can declare or override a key without a plain `key:` line: flow mappings, explicit,
// escaped and merge keys, document markers, anchors, aliases, tags, exotic line breaks.
const ODD_YAML = [
  /^\s*([{?[]|<<|\.\.\.\s*$|"[^"]*\\)/m,
  /(^\s*(-\s+)?|:\s+|[[{,]\s*)([&*][^\s&*,[\]{}]+|![^\s`])/m,
  /[\u0085\u2028\u2029]/,
];

/**
 * The `command:` values under `hooks`; undefined when they are not in the plain documented shape.
 * There is no YAML parser here, and a hook must never go unnoticed.
 */
function hookCommands({ inline, block }: { inline: string; block: string[] }): string[] | undefined {
  const empty = !block.some((l) => l.trim() && !l.trimStart().startsWith('#'));
  if (empty && /^(\{\s*\}|\[\s*\]|null|~)?$/.test(inline)) return [];
  if (inline) return undefined;
  const commands: string[] = [];
  for (let i = 0; i < block.length; i++) {
    const line = block[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const command = /^(\s*(?:-\s+)?)command\s*:\s*(.*)$/.exec(line);
    if (command) {
      const value = command[2]!.trim();
      if (/^[|>][+-]?$/.test(value)) {
        const parts: string[] = [];
        while (i + 1 < block.length && (!block[i + 1]!.trim() || indentOf(block[i + 1]!) > command[1]!.length)) {
          parts.push(block[++i]!.trim());
        }
        commands.push(parts.join(value.startsWith('|') ? '\n' : ' ').trim());
      } else if (value && !/^[&*!{[]/.test(value) && (!/^["']/.test(value) || QUOTED.test(value))) {
        commands.push(scalar(value));
      } else {
        return undefined;
      }
    } else if (!/^\s*(-\s*)?([A-Za-z]+\s*:|(matcher|type|timeout|statusMessage|once|async)\s*:\s*(?![&*{[|>])("[^"]*"|'[^']*'|[^"'#{}[\]]*))\s*$/.test(line) && !/^\s*-\s*$/.test(line)) {
      return undefined;
    }
  }
  return commands.length ? commands : undefined;
}

/** What frontmatter runs or pre-approves. `ambiguous`: only reading all of it tells. */
function readFrontmatter(lines: string[]): { commands: string[]; allowedTools: string; ambiguous: boolean } {
  const raw = lines.join('\n');
  const odd = ODD_YAML.some((re) => re.test(raw));
  const hooks = frontmatterBlocks(lines, 'hooks');
  const tools = frontmatterBlocks(lines, 'allowed-tools');
  // An escape can spell a key without its letters appearing.
  const oddlyDeclared = (key: string) => odd && (raw.includes(key) || /\\[xuU]/.test(raw));
  let ambiguous = hooks.length > 1 || tools.length > 1 || oddlyDeclared('hook') || oddlyDeclared('allowed-tools');
  ambiguous ||= tools.some((t) => /^\{|^\[(?!.*\]$)/.test(t.inline));
  const commands = hooks[0] && !ambiguous ? hookCommands(hooks[0]) : [];
  ambiguous ||= commands === undefined;
  return {
    commands: ambiguous ? [] : commands!,
    allowedTools: tools
      .flatMap((t) => [t.inline, ...t.block.map((l) => l.replace(/^\s*-\s+/, ''))])
      .filter(Boolean)
      .join(', '),
    ambiguous,
  };
}

/** Claude dynamic context: inline !`cmd` and fenced ```! blocks, run when the skill is loaded. */
function dynamicCommands(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})\s*!(.*)$/.exec(lines[i]!);
    if (fence) {
      const body = fence[2]!.trim() ? [fence[2]!.trim()] : [];
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i]!);
      out.push(body.join('\n').trim());
      continue;
    }
    for (const m of lines[i]!.matchAll(/!(`+)(.+?)\1/g)) out.push(m[2]!.trim());
  }
  return out.filter(Boolean);
}

const SUFFIXED = '[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|URL|URI|ID)';
const VARIABLE_PATTERNS = [
  /process\.env(?:\.|\[\s*["'])([A-Z_][A-Z0-9_]*)/g,
  /(?:os\.environ(?:\.get\(|\[)|os\.getenv\()\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  new RegExp(`(?:\\$\\{?|\\bexport\\s+)(${SUFFIXED})(?![A-Za-z0-9_])`, 'g'),
];
const ENV_EXAMPLE = /(^|\/)\.env\.(example|sample|template)$/i;

function findVariables(files: SkillFile[]): BrowsePreviewVariable[] {
  const names = new Set<string>();
  for (const file of files) {
    if (file.data.includes(0)) continue;
    const text = file.data.toString('utf8');
    const patterns = ENV_EXAMPLE.test(file.path)
      ? [...VARIABLE_PATTERNS, /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/gm]
      : VARIABLE_PATTERNS;
    for (const re of patterns) for (const m of text.matchAll(re)) names.add(m[1]!);
  }
  return [...names]
    .sort()
    .slice(0, 100)
    .map((name) => ({ name, secret: /(KEY|TOKEN|SECRET|PASSWORD)$/.test(name) }));
}

const isScript = (f: SkillFile) =>
  f.executable || /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|exe)$/i.test(f.path) || f.data.subarray(0, 2).toString() === '#!';

function inspect(files: SkillFile[], fallbackName: string) {
  const main = files.find((f) => f.path === 'SKILL.md')!.data;
  const { lines, unterminated } = splitFrontmatter(main.toString('utf8'));
  const fm = parseSkillFrontmatter(`---\n${lines.join('\n')}\n---`);
  const warnings: string[] = [];
  const declared = fm.name?.trim();
  const name = declared && isValidSkillName(declared) ? declared : slugify(fallbackName);
  const listedName = discoveredSkillName(name, main);
  if (!lines.length || unterminated) warnings.push('SKILL.md has no complete frontmatter.');
  if (listedName !== name) {
    warnings.push(
      `The name in SKILL.md is not valid: the folder is "${name}" and the list shows it as "${literal(listedName, 100)}".`,
    );
  }
  const summary = plain(fm.description ?? '', 500);
  if (!summary) warnings.push('SKILL.md has no description, so agents may not know when to use it.');

  // Entries are [text, limit]: an ambiguous frontmatter is shown (practically) whole.
  const commands: [string, number][] = [];
  const allowed = new Set<string>();
  let ambiguous = false;
  for (const file of files.filter((f) => /(^|\/)skill\.md$/i.test(f.path))) {
    const text = file.data.toString('utf8');
    const front = splitFrontmatter(text).lines;
    const read = readFrontmatter(front);
    if (read.ambiguous) {
      ambiguous = true;
      commands.push([`frontmatter of ${file.path}:\n${front.join('\n')}`, MAX_FRONTMATTER_SHOWN]);
    }
    for (const c of [...read.commands, ...dynamicCommands(text)]) commands.push([c, MAX_COMMAND]);
    if (file.path === 'SKILL.md' && read.allowedTools) allowed.add(literal(read.allowedTools, MAX_COMMAND));
  }
  const shown = commands.map(([c, max]) => [c.replace(UNSAFE_CHARS, ''), max] as const);
  if (ambiguous) {
    warnings.push('The frontmatter is ambiguous about what it runs or pre-approves: read it in full among the commands.');
  }
  if (shown.some(([c, max]) => c.length > max)) warnings.push('Some commands are too long to be shown in full.');
  for (const tools of allowed) warnings.push(`Tools pre-approved while the skill is in use: ${tools}`);
  const scripts = files.filter(isScript).length;
  if (scripts) warnings.push(`${scripts} bundled script(s) or executable(s): the agent may run them.`);

  return {
    name,
    listedName,
    summary,
    warnings,
    commands: shown.map(([c, max]) => (c.length > max ? `${c.slice(0, max)}…` : c)),
    variables: findVariables(files),
  };
}

export interface SkillBrowserOptions {
  fetcher?: BrowseFetcher;
  homeDir?: string;
  now?: () => number;
}

export class SkillBrowser {
  private readonly fetcher: BrowseFetcher;
  private readonly homeDir: string;
  private readonly now: () => number;
  private catalog?: Catalog;
  private failedAt?: number;
  private refreshing?: Promise<Catalog>;
  private readonly previews = new Map<string, StoredPreview>();
  /** Folder and listed name of the entries previewed so far, which may differ from the guess. */
  private readonly knownNames = new Map<string, string[]>();

  constructor(options: SkillBrowserOptions = {}) {
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
    this.homeDir = options.homeDir ?? os.homedir();
    this.now = options.now ?? Date.now;
  }

  private async load(): Promise<Catalog & { stale?: boolean }> {
    const cached = this.catalog;
    if (cached) {
      if (this.failedAt !== undefined && this.now() - this.failedAt < RETRY_MS) return { ...cached, stale: true };
      if (this.failedAt === undefined && this.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached;
    }
    this.refreshing ??= loadCatalog(this.fetcher, this.now)
      .then((next) => {
        this.failedAt = undefined;
        return (this.catalog = next);
      })
      .catch((err) => {
        this.failedAt = this.now();
        throw err;
      })
      .finally(() => (this.refreshing = undefined));
    try {
      return await this.refreshing;
    } catch (err) {
      if (cached) return { ...cached, stale: true };
      throw err instanceof BrowseError ? err : new BrowseError(502, `Could not load the skill catalog: ${(err as Error).message}`);
    }
  }

  async search(q: string, offset: number, limit: number): Promise<BrowseResponse> {
    const { entries, fetchedAt, stale } = await this.load();
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches: { entry: CatalogEntry; rank: number }[] = [];
    for (const entry of entries) {
      const { name, summary, category, repo } = entry.item;
      const all = [name, summary, category, repo].join('\n').toLowerCase();
      if (!words.every((w) => all.includes(w))) continue;
      matches.push({ entry, rank: words.every((w) => name.toLowerCase().includes(w)) ? 0 : 1 });
    }
    matches.sort((a, b) => a.rank - b.rank);
    const installed = new Set(discoverSharedSkills(this.homeDir).flatMap((s) => [s.name, s.dirName]));
    return {
      items: matches.slice(offset, offset + limit).map(({ entry }) => ({
        ...entry.item,
        installed:
          !!entry.source &&
          [targetName(entry.source), ...(this.knownNames.get(entry.item.id) ?? [])].some((n) => installed.has(n)),
      })),
      total: matches.length,
      source: SOURCE,
      fetchedAt,
      ...(stale ? { stale: true } : {}),
    };
  }

  async preview(id: string): Promise<BrowsePreview> {
    const found = (await this.load()).entries.find((e) => e.item.id === id);
    if (!found) throw new BrowseError(404, 'This skill is not in the catalog');
    const { item, source } = found;
    const base: BrowsePreview = {
      kind: 'skill',
      name: item.name,
      ...(item.summary ? { summary: item.summary } : {}),
      source: { url: item.url, ...(item.repo ? { repo: item.repo } : {}) },
      commands: [],
      files: [],
      variables: [],
      warnings: [],
    };
    if (!source) return { ...base, blocked: 'tillr cannot install this entry: open its page instead.' };

    const { owner, repo, ref, path: dir } = source;
    const commit = await resolveCommit(this.fetcher, owner, repo, ref);
    const tree = await fetchTree(this.fetcher, owner, repo, commit);
    const encoded = dir ? `/${dir.split('/').map(encodeURIComponent).join('/')}` : '';
    base.source = {
      url: `https://github.com/${owner}/${repo}/tree/${commit}${encoded}`,
      repo: `${owner}/${repo}`,
      commit,
      ...(dir ? { path: dir } : {}),
    };
    if (tree.truncated) return { ...base, blocked: 'The repository is too large to be listed in full.' };

    const prefix = dir ? `${dir}/` : '';
    const selected = tree.entries
      .filter((e) => e.type !== 'tree' && e.path.startsWith(prefix))
      .map((e) => ({ ...e, path: e.path.slice(prefix.length) }))
      // Repository metadata is not part of a skill that is a whole repository.
      .filter((e) => dir || !e.path.split('/').some((s) => /^\.git./i.test(s)));
    base.files = selected.slice(0, MAX_FILES).map((e) => ({
      path: literal(e.path, 400),
      size: e.size ?? 0,
      ...(e.mode === '100755' ? { executable: true } : {}),
    }));
    const problem = selected.some((e) => e.path === 'SKILL.md') ? checkTree(selected) : 'There is no SKILL.md in this folder.';
    if (problem) return { ...base, blocked: problem };

    const files = await mapLimit(selected, CONCURRENCY, async (e): Promise<SkillFile> => {
      // The declared sizes add up to at most MAX_BYTES, and no file may exceed its own.
      const data = await download(this.fetcher, rawUrl(owner, repo, commit, prefix + e.path), e.size!);
      if (gitBlobSha(data) !== e.sha) {
        throw new BrowseError(502, `The downloaded content of ${literal(e.path, 120)} does not match the commit`);
      }
      return { path: e.path, data, executable: e.mode === '100755' };
    });

    const { name, listedName, summary, warnings, commands, variables } = inspect(files, dir.split('/').pop() || repo);
    const preview: BrowsePreview = {
      ...base,
      name: name || item.name,
      ...(summary ? { summary } : {}),
      commands,
      variables,
      warnings,
    };
    if (!isValidSkillName(name)) return { ...preview, blocked: 'No valid skill name can be derived for it.' };
    preview.destination = path.join(this.homeDir, '.agents', 'skills', name);
    this.knownNames.set(id, [name, listedName]);
    const taken = [name, listedName].find((n) => sharedSkillExists(n, this.homeDir));
    if (taken !== undefined) return { ...preview, blocked: `A shared skill named "${literal(taken, 100)}" already exists` };

    this.prunePreviews();
    const previewId = randomBytes(24).toString('base64url');
    this.previews.set(previewId, { name, files, expires: this.now() + PREVIEW_TTL_MS });
    while (this.previews.size > MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
    return { previewId, ...preview };
  }

  private prunePreviews(): void {
    for (const [id, p] of this.previews) if (p.expires <= this.now()) this.previews.delete(id);
  }

  /**
   * Writes the previewed bytes and returns the name the skill is listed under. Synchronous, so one
   * preview cannot be installed twice.
   */
  install(body: unknown): string {
    const { previewId, confirm } = (body ?? {}) as Record<string, unknown>;
    if (typeof previewId !== 'string' || !previewId || confirm !== true) {
      throw new BrowseError(400, 'previewId and confirm: true are required');
    }
    this.prunePreviews();
    const preview = this.previews.get(previewId);
    if (!preview) throw new BrowseError(410, 'This preview has expired: open it again');
    const listedName = installSharedSkill(preview.name, preview.files, this.homeDir);
    this.previews.delete(previewId);
    return listedName;
  }
}
