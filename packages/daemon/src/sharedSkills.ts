/**
 * Skills shared by every engine, kept in `~/.agents/skills`. codex, copilot, kimi, opencode and agy
 * read that folder themselves; claude only reads `~/.claude/skills`, so it gets links; native gets
 * the `skill` tool (native/skillTool.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, ExtensionItem } from '@tillr/shared';

export const SHARED_SKILLS_ORIGIN = '~/.agents/skills';
const ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'native'];
/** Engines where tillr controls what gets loaded, so `tillr-engines` is really enforced. */
const ENFORCED: readonly AgentType[] = ['claude', 'native'];
/** Folders an engine reads besides the shared one, relative to the home directory. */
const ENGINE_SKILL_DIRS: Partial<Record<AgentType, string[]>> = {
  codex: ['.codex/skills'],
  copilot: ['.copilot/skills'],
  kimi: ['.kimi-code/skills'],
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
    value = value.replace(/^(["'])(.*)\1$/, '$2');
    out[m[1]] = value;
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

function planClaudeLinks(homeDir: string): ClaudeLinkPlan[] {
  const skills = discoverSharedSkills(homeDir);
  if (skills.length === 0) return [];
  const claudeRoot = path.join(homeDir, '.claude', 'skills');
  const sharedRoot = realpathOrNull(path.join(homeDir, '.agents', 'skills'));
  const wholeFolder = realpathOrNull(claudeRoot) === sharedRoot;
  const claude = wholeFolder ? [] : readSkillDir(claudeRoot);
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
): Map<string, string> {
  const failures = new Map<string, string>();
  try {
    for (const { skill, state } of planClaudeLinks(homeDir)) {
      if (state !== 'missing') continue;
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
    const engineDirs = (ENGINE_SKILL_DIRS[agent] ?? []).map((dir) => ({ dir, entries: readSkillDir(path.join(homeDir, dir)) }));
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
      if (clash) items.push(conflictItem(agent, skill, `~/${clash.dir}`));
      else if (skill.engines.includes(agent)) items.push(sharedItem(skill));
      else items.push(inactiveItem(skill, incompatibleReason(agent), { enabled: !ENFORCED.includes(agent) }));
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}
