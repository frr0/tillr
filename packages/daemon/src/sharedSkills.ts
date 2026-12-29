/**
 * Skills shared by every engine, kept in `~/.agents/skills`. codex, copilot, kimi, grok, mistral, opencode and agy
 * read that folder themselves; claude only reads `~/.claude/skills`, so it gets links; native gets
 * the `skill` tool (native/skillTool.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, ExtensionItem } from '@tillr/shared';

export const SHARED_SKILLS_ORIGIN = '~/.agents/skills';
const ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];
/** Engines where tillr controls what gets loaded, so `tillr-engines` is really enforced. */
const ENFORCED: readonly AgentType[] = ['claude', 'native'];
/** Folders an engine reads besides the shared one, relative to the home directory. */
const ENGINE_SKILL_DIRS: Partial<Record<AgentType, string[]>> = {
  codex: ['.codex/skills'],
  copilot: ['.copilot/skills'],
  kimi: ['.kimi-code/skills'],
  grok: ['.grok/skills'],
  mistral: ['.vibe/skills'],
  opencode: ['.config/opencode/skills', '.claude/skills'],
};
const SUMMARY_MAX = 100;
const FRONTMATTER_BYTES = 64 * 1024;

export interface SkillEntry {
  dirName: string;
  /** Entry inside the scanned folder (may be a symlink). */
  path: string;
  realPath: string;
  /** Frontmatter name, else the folder name. */
  name: string;
  description?: string;
  /** Engines the skill is meant for. */
  engines: readonly AgentType[];
}

export function truncateSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SUMMARY_MAX ? `${flat.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : flat;
}

function frontmatterLines(text: string): string[] | undefined {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1].split(/\r?\n/);
}

/** JSON-style double quotes are unescaped; other quoted values are only stripped. */
function unquote(value: string): string {
  if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      // YAML-only escapes: fall through.
    }
  }
  return value.replace(/^(["'])(.*)\1$/, '$2');
}

/** Minimal frontmatter reader: `key: value` lines and `>`/`|` folded blocks of the first `---` block. */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const lines = frontmatterLines(text);
  if (!lines) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      value = parts.join(' ');
    }
    out[m[1]] = unquote(value);
  }
  return { name: out.name, description: out.description };
}

/** `metadata:` > `tillr-engines:`; absent or naming no known engine means every engine. */
export function parseSkillEngines(text: string): readonly AgentType[] {
  const lines = frontmatterLines(text) ?? [];
  const start = lines.findIndex((l) => /^metadata:\s*$/.test(l));
  if (start === -1) return ENGINES;
  for (let i = start + 1; i < lines.length && /^(\s|$)/.test(lines[i]); i++) {
    const m = /^\s+tillr-engines:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let value = m[1];
    // Block list: `- claude` lines, blank and comment lines allowed in between.
    if (/^(#.*)?$/.test(value)) {
      value = '';
      while (i + 1 < lines.length && /^\s*(-\s.*|#.*)?$/.test(lines[i + 1])) {
        value += ` ${/^\s*-\s+([^#]*)/.exec(lines[++i])?.[1] ?? ''}`;
      }
    }
    const words = new Set(value.toLowerCase().split(/[\s,[\]"']+/));
    const known = ENGINES.filter((e) => words.has(e));
    return known.length > 0 ? known : ENGINES;
  }
  return ENGINES;
}

function readHead(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(FRONTMATTER_BYTES);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** Skill folders (or links to folders) holding a regular SKILL.md, sorted by folder name, unique by name. */
export function readSkillDir(root: string): SkillEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const dirName of names) {
    const entry = path.join(root, dirName);
    try {
      const file = path.join(entry, 'SKILL.md');
      if (!fs.statSync(file).isFile()) continue;
      const text = readHead(file);
      const fm = parseSkillFrontmatter(text);
      const name = fm.name?.trim() || dirName;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({
        dirName,
        path: entry,
        realPath: fs.realpathSync(entry),
        name,
        ...(fm.description ? { description: fm.description } : {}),
        engines: parseSkillEngines(text),
      });
    } catch {
      // Broken link or unreadable skill.
    }
  }
  return out;
}

export function discoverSharedSkills(homeDir: string = os.homedir()): SkillEntry[] {
  return readSkillDir(path.join(homeDir, '.agents', 'skills'));
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

interface ClaudeLinkPlan {
  skill: SkillEntry;
  state: 'linked' | 'incompatible' | 'conflict' | 'missing';
}

function planClaudeLinks(homeDir: string, read = readSkillDir): ClaudeLinkPlan[] {
  const skills = read(path.join(homeDir, '.agents', 'skills'));
  if (skills.length === 0) return [];
  const claudeRoot = path.join(homeDir, '.claude', 'skills');
  const sharedRoot = realpathOrNull(path.join(homeDir, '.agents', 'skills'));
  const wholeFolder = realpathOrNull(claudeRoot) === sharedRoot;
  const claude = wholeFolder ? [] : read(claudeRoot);
  // Every entry counts here, including the ones deduped by name above.
  let entries: string[] = [];
  try {
    entries = wholeFolder ? [] : fs.readdirSync(claudeRoot);
  } catch {
    // No claude skills folder yet.
  }
  const linked = new Set(entries.map((e) => realpathOrNull(path.join(claudeRoot, e))));
  return skills.map((skill) => ({
    skill,
    state:
      wholeFolder || linked.has(skill.realPath)
        ? 'linked'
        : !skill.engines.includes('claude')
          ? 'incompatible'
          : exists(path.join(claudeRoot, skill.dirName)) || claude.some((c) => c.name === skill.name)
            ? 'conflict'
            : 'missing',
  }));
}

/**
 * Links claude-compatible shared skills into `~/.claude/skills`. Only ever adds links: existing
 * entries are never overwritten, renamed or removed. Returns the failures by skill name; never throws.
 */
export function linkClaudeSkills(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  disabled: readonly string[] = [],
): Map<string, string> {
  const failures = new Map<string, string>();
  try {
    for (const { skill, state } of planClaudeLinks(homeDir)) {
      if (state !== 'missing' || disabled.includes(skill.name)) continue;
      try {
        const root = path.join(homeDir, '.claude', 'skills');
        fs.mkdirSync(root, { recursive: true });
        fs.symlinkSync(skill.path, path.join(root, skill.dirName), platform === 'win32' ? 'junction' : 'dir');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST' && realpathOrNull(path.join(homeDir, '.claude', 'skills', skill.dirName)) === skill.realPath) continue;
        failures.set(skill.name, (err as Error).message);
        console.warn(`[tillr] could not link shared skill ${skill.name} for claude: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    console.warn('[tillr] could not link shared skills for claude:', (err as Error).message);
  }
  return failures;
}

function incompatibleReason(agent: AgentType): string {
  const base = `Not listed for ${agent} in tillr-engines.`;
  return ENFORCED.includes(agent)
    ? base
    : `${base} ${agent} still loads it by itself from ${SHARED_SKILLS_ORIGIN}; tillr only enforces this for claude and native.`;
}

export function disabledSharedSkillEntries(homeDir: string = os.homedir(), disabled: readonly string[]): SkillEntry[] {
  return discoverSharedSkills(homeDir).filter((s) => disabled.includes(s.name));
}

function engineSkillDirs(
  homeDir: string,
  agent: AgentType,
  env: Record<string, string | undefined> = process.env,
): Array<{ label: string; root: string }> {
  if (agent === 'mistral') {
    const vibeHome = env.VIBE_HOME?.trim();
    if (vibeHome) {
      const root = path.join(vibeHome, 'skills');
      return [{ label: root, root }];
    }
  }
  return (ENGINE_SKILL_DIRS[agent] ?? []).map((d) => ({ label: `~/${d}`, root: path.join(homeDir, d) }));
}

/** A different skill with the same name in a folder the engine also reads. */
function engineDirClash(
  homeDir: string,
  agent: AgentType,
  skill: SkillEntry,
  extraDirs: string[] = [],
  read = readSkillDir,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const dirs = [...engineSkillDirs(homeDir, agent, env), ...extraDirs.map((root) => ({ label: root, root }))];
  return dirs.find(({ root }) =>
    read(root).some((e) => (e.name === skill.name || e.dirName === skill.dirName) && e.realPath !== skill.realPath),
  )?.label;
}

/** Disabled shared skills that can be denied by name without also denying an own skill of the engine. */
export function deniableSkillNames(
  agent: AgentType,
  disabled: readonly string[],
  homeDir: string = os.homedir(),
  cwd?: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const project = cwd ? [path.join(cwd, '.claude', 'skills'), path.join(cwd, '.opencode', 'skills')] : [];
  return disabledSharedSkillEntries(homeDir, disabled)
    .filter((skill) => !engineDirClash(homeDir, agent, skill, project, undefined, env))
    .map((skill) => skill.name);
}

/** `skillOverrides` keys that keep claude from loading the linked shared skills that are disabled. */
export function claudeSkillKeysOff(homeDir: string = os.homedir(), disabled: readonly string[], cwd?: string): string[] {
  const skills = disabledSharedSkillEntries(homeDir, disabled);
  if (skills.length === 0) return [];
  const personal = readSkillDir(path.join(homeDir, '.claude', 'skills'));
  const project = cwd ? readSkillDir(path.join(cwd, '.claude', 'skills')) : [];
  const keys = new Set<string>();
  for (const skill of skills) {
    const own = [...personal, ...project].filter((e) => e.realPath !== skill.realPath);
    for (const entry of personal.filter((e) => e.realPath === skill.realPath)) {
      for (const key of [entry.name, entry.dirName]) {
        if (!own.some((o) => o.name === key || o.dirName === key)) keys.add(key);
      }
    }
  }
  return [...keys];
}

/**
 * `skillOverrides` keys for the skills one chat turned off: each id, plus the folder name of the
 * personal or project skill it names, unless that folder name also belongs to another skill.
 */
export function claudeChatSkillKeys(homeDir: string = os.homedir(), ids: readonly string[], cwd?: string): string[] {
  const entries = [
    ...readSkillDir(path.join(homeDir, '.claude', 'skills')),
    ...(cwd ? readSkillDir(path.join(cwd, '.claude', 'skills')) : []),
  ];
  const keys = new Set(ids);
  for (const entry of entries) {
    if (!ids.includes(entry.name)) continue;
    const taken = entries.some(
      (o) => o.realPath !== entry.realPath && !ids.includes(o.name) && (o.name === entry.dirName || o.dirName === entry.dirName),
    );
    if (!taken) keys.add(entry.dirName);
  }
  return [...keys];
}

/** Engines that read the shared folder themselves and offer tillr no per-skill switch. */
const NO_SKILL_SWITCH: readonly AgentType[] = ['agy', 'copilot', 'kimi', 'grok', 'mistral'];
const DISABLED_REASON = 'Turned off for all engines.';
const stillLoadsReason = (agent: AgentType) =>
  `Turned off, but ${agent} still loads it by itself from ${SHARED_SKILLS_ORIGIN}: tillr has no switch for it.`;

/** Reads each skill folder once, for the length of one request. */
export function skillSnapshot(homeDir: string = os.homedir(), env: Record<string, string | undefined> = process.env) {
  const dirs = new Map<string, SkillEntry[]>();
  const read = (root: string): SkillEntry[] => {
    let entries = dirs.get(root);
    if (!entries) dirs.set(root, (entries = readSkillDir(root)));
    return entries;
  };
  let plan: ClaudeLinkPlan[] | undefined;
  return {
    homeDir,
    env,
    read,
    skills: () => read(path.join(homeDir, '.agents', 'skills')),
    claudePlan: () => (plan ??= planClaudeLinks(homeDir, read)),
  };
}

/** How one shared skill behaves in new chats of an engine. */
export function sharedSkillState(
  agent: AgentType,
  skill: SkillEntry,
  disabled: boolean,
  snapshot = skillSnapshot(),
): { active: boolean; reason?: string } {
  let linked = false;
  if (agent === 'claude') {
    const state = snapshot.claudePlan().find((p) => p.skill.name === skill.name)?.state;
    if (state === 'conflict') {
      return { active: false, reason: 'claude has a different skill with this name in ~/.claude/skills.' };
    }
    linked = state === 'linked';
  } else {
    const clash = engineDirClash(snapshot.homeDir, agent, skill, [], snapshot.read, snapshot.env);
    if (clash) return { active: false, reason: `${agent} has a different skill with this name in ${clash}.` };
  }
  if (disabled) {
    return NO_SKILL_SWITCH.includes(agent) ? { active: true, reason: stillLoadsReason(agent) } : { active: false, reason: DISABLED_REASON };
  }
  if (!skill.engines.includes(agent)) {
    return { active: linked || !ENFORCED.includes(agent), reason: incompatibleReason(agent) };
  }
  return { active: true };
}

function sharedItem(skill: SkillEntry, extra: Partial<ExtensionItem> = {}): ExtensionItem {
  return {
    id: skill.name,
    name: skill.name,
    enabled: true,
    source: 'tillr',
    origin: SHARED_SKILLS_ORIGIN,
    toggleable: false,
    ...(skill.description ? { summary: truncateSummary(skill.description) } : {}),
    ...extra,
  };
}

function inactiveItem(skill: SkillEntry, reason: string, extra: Partial<ExtensionItem> = {}): ExtensionItem {
  return sharedItem(skill, { enabled: false, inactive: true, inactiveReason: reason, ...extra });
}

function conflictItem(agent: AgentType, skill: SkillEntry, folder: string): ExtensionItem {
  return inactiveItem(skill, `Name conflict: ${agent} already has a different skill named "${skill.name}" in ${folder}.`, {
    id: `shared:${skill.name}`,
  });
}

/** Adds the shared skills to the ones the engine reported; the engine's own items win on a name clash. */
export function mergeSharedSkills(
  agent: AgentType,
  engineItems: ExtensionItem[],
  homeDir: string = os.homedir(),
  linkFailures: Map<string, string> = new Map(),
  disabled: readonly string[] = [],
  env: Record<string, string | undefined> = process.env,
): ExtensionItem[] {
  const items = [...engineItems];
  const incompatible = (skill: SkillEntry): Partial<ExtensionItem> =>
    skill.engines.includes(agent) ? {} : { inactive: true, inactiveReason: incompatibleReason(agent) };
  const replace = (old: ExtensionItem, next: ExtensionItem) => {
    items[items.indexOf(old)] = next;
  };

  if (agent === 'claude') {
    const entries = readSkillDir(path.join(homeDir, '.claude', 'skills'));
    for (const { skill, state } of planClaudeLinks(homeDir)) {
      const entry = entries.find((e) => e.realPath === skill.realPath);
      const own = entry && items.find((i) => i.id === entry.name);
      if (own) {
        // Linked: keeps the skillOverrides toggle.
        replace(own, { ...own, source: 'tillr', origin: SHARED_SKILLS_ORIGIN, toggleable: true, ...incompatible(skill) });
      } else if (state === 'conflict') {
        items.push(conflictItem(agent, skill, '~/.claude/skills'));
      } else if (state === 'incompatible') {
        items.push(inactiveItem(skill, incompatibleReason(agent)));
      } else if (state === 'missing') {
        const failure = linkFailures.get(skill.name);
        items.push(
          inactiveItem(
            skill,
            failure
              ? `Could not link into ~/.claude/skills: ${failure}`
              : 'Not linked into ~/.claude/skills yet; the link is created when a claude chat starts.',
          ),
        );
      }
    }
  } else {
    const engineDirs = engineSkillDirs(homeDir, agent, env).map(({ label, root }) => ({
      label,
      entries: readSkillDir(root),
    }));
    for (const skill of discoverSharedSkills(homeDir)) {
      const own = items.find((i) => i.name === skill.name);
      if (own) {
        const location = own.origin?.replace(/^~(?=$|[\\/])/, homeDir);
        if (location && realpathOrNull(location) === skill.realPath) {
          // The engine reporting this very skill (agy): keep its state and toggle.
          replace(own, { ...own, source: 'tillr', origin: SHARED_SKILLS_ORIGIN, ...incompatible(skill) });
        } else {
          items.push(conflictItem(agent, skill, own.origin ?? 'its own skills'));
        }
        continue;
      }
      const clash = engineDirs.find(({ entries }) =>
        entries.some((e) => (e.name === skill.name || e.dirName === skill.dirName) && e.realPath !== skill.realPath),
      );
      if (clash) items.push(conflictItem(agent, skill, clash.label));
      else if (skill.engines.includes(agent)) items.push(sharedItem(skill));
      else items.push(inactiveItem(skill, incompatibleReason(agent), { enabled: !ENFORCED.includes(agent) }));
    }
  }
  const off = items.map((item) => {
    if (item.origin !== SHARED_SKILLS_ORIGIN || item.id.startsWith('shared:') || !disabled.includes(item.name)) return item;
    return NO_SKILL_SWITCH.includes(agent)
      ? { ...item, inactive: true, inactiveReason: stillLoadsReason(agent), toggleable: false }
      : { ...item, enabled: false, inactive: true, inactiveReason: DISABLED_REASON, toggleable: false };
  });
  return off.sort((a, b) => a.name.localeCompare(b.name));
}

export class SharedSkillError extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message);
    this.name = 'SharedSkillError';
  }
}

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_DESCRIPTION = 1024;
const MAX_INSTRUCTIONS_BYTES = 100 * 1024;

export const isValidSkillName = (name: string) =>
  name.length <= 64 && SKILL_NAME_RE.test(name) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(name);

/** Creates `~/.agents/skills/<name>/SKILL.md`; never overwrites anything. */
export function createSharedSkill(body: unknown, homeDir: string = os.homedir()): string {
  const bad = (message: string) => new SharedSkillError(400, message);
  const { name, description, instructions } = (body ?? {}) as Record<string, unknown>;
  if (typeof name !== 'string' || !isValidSkillName(name)) {
    throw bad('name must be lowercase letters, digits and single hyphens, at most 64 characters');
  }
  if (
    typeof description !== 'string' ||
    !description.trim() ||
    description.length > MAX_DESCRIPTION ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(description)
  ) {
    throw bad(`description must be a single line of at most ${MAX_DESCRIPTION} characters`);
  }
  if (
    typeof instructions !== 'string' ||
    !instructions.trim() ||
    instructions.includes('\0') ||
    Buffer.byteLength(instructions) > MAX_INSTRUCTIONS_BYTES
  ) {
    throw bad(`instructions must be non-empty and at most ${MAX_INSTRUCTIONS_BYTES / 1024} KB`);
  }
  const root = path.join(homeDir, '.agents', 'skills');
  const exists409 = () => new SharedSkillError(409, `A shared skill named "${name}" already exists`);
  if (discoverSharedSkills(homeDir).some((s) => s.name === name)) throw exists409();
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, name);
  try {
    fs.mkdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw exists409();
    throw err;
  }
  const file = path.join(dir, 'SKILL.md');
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'wx');
    fs.writeFileSync(
      fd,
      `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${instructions.trimEnd()}\n`,
    );
  } catch (err) {
    if (fd !== undefined) fs.rmSync(file, { force: true });
    try {
      fs.rmdirSync(dir);
    } catch {
      // Something else is in there: leave it.
    }
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return name;
}

export function sharedSkillExists(name: string, homeDir: string = os.homedir()): boolean {
  return (
    (isValidSkillName(name) && exists(path.join(homeDir, '.agents', 'skills', name))) ||
    discoverSharedSkills(homeDir).some((s) => s.name === name)
  );
}

export interface SkillFile {
  /** Relative, `/`-separated, already validated by the caller. */
  path: string;
  data: Buffer;
  executable?: boolean;
}

/** The name discovery reports for a skill folder holding this SKILL.md. */
export function discoveredSkillName(dirName: string, skillMd: Buffer): string {
  return parseSkillFrontmatter(skillMd.toString('utf8', 0, FRONTMATTER_BYTES)).name?.trim() || dirName;
}

/**
 * Writes a whole skill folder, staged outside `skills/` so it appears complete or not at all.
 * Returns the name the skill is listed under.
 */
export function installSharedSkill(name: string, files: readonly SkillFile[], homeDir: string = os.homedir()): string {
  if (!isValidSkillName(name)) throw new SharedSkillError(400, 'Invalid skill name');
  const main = files.find((f) => f.path === 'SKILL.md');
  const listedName = main ? discoveredSkillName(name, main.data) : name;
  const conflict = (taken: string) => new SharedSkillError(409, `A shared skill named "${taken}" already exists`);
  const exists409 = () => conflict(name);
  const taken = [name, listedName].find((n) => sharedSkillExists(n, homeDir));
  if (taken !== undefined) throw conflict(taken);
  const agents = path.join(homeDir, '.agents');
  const target = path.join(agents, 'skills', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(agents, '.install-'));
  try {
    for (const file of files) {
      const out = path.resolve(staging, file.path);
      if (!out.startsWith(staging + path.sep)) throw new SharedSkillError(400, 'Unsafe file path');
      const mode = file.executable ? 0o755 : 0o644;
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, file.data, { flag: 'wx', mode });
      fs.chmodSync(out, mode);
    }
    fs.chmodSync(staging, 0o755);
    // rename would silently replace an empty folder.
    if (exists(target)) throw exists409();
    try {
      fs.renameSync(staging, target);
    } catch (err) {
      if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw exists409();
      throw err;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return listedName;
}
