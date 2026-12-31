import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parse as parseJsonc,
  parseTree,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser';
import type {
  AgentType,
  ExtensionItem,
  ExtensionsResponse,
  ToggleExtensionRequest,
} from '@tillr/shared';
import { isNodeSea } from './sea.js';
import { linkClaudeSkills, mergeSharedSkills, readSkillDir, truncateSummary } from './sharedSkills.js';

const execFileAsync = promisify(execFile);

const SAFE_ID_RE = /^[a-zA-Z0-9._:@/\-\s]{1,160}$/;

/**
 * Skill ids are free-form frontmatter names, wider than other extension ids. They only reach JSON,
 * in-memory lists and API bodies, never a command-line argument of their own.
 */
export function isValidSkillId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 1024 && !/\p{Cc}/u.test(id);
}

export function isValidExtensionId(id: string): boolean {
  return typeof id === 'string' && id.trim().length > 0 && !id.startsWith('-') && SAFE_ID_RE.test(id);
}

function geminiSettingsPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.gemini', 'settings.json');
}

function claudeJsonPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.claude.json');
}

function claudeSettingsPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.claude', 'settings.json');
}

/** Pseudo MCP id that stands for all the claude.ai account connectors (Notion, Calendar, ...). */
export const CLAUDE_AI_CONNECTORS_ID = 'claude.ai';
const CONNECTORS_ENV = 'ENABLE_CLAUDEAI_MCP_SERVERS';

function settingsEnv(settings: Record<string, unknown>): Record<string, unknown> {
  return settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
    ? (settings.env as Record<string, unknown>)
    : {};
}

/** Off unless explicitly enabled: the connectors add about 14k tokens to every request. */
function connectorsEnabled(settings: Record<string, unknown>): boolean {
  const value = settingsEnv(settings)[CONNECTORS_ENV] ?? process.env[CONNECTORS_ENV];
  return ['true', '1'].includes(String(value).toLowerCase());
}

function claudeHookSettings(tillrHookUrl: string): Record<string, unknown> {
  const hook = (timeout: number) => ({
    type: 'http',
    url: tillrHookUrl,
    timeout,
    onFailure: 'block',
    headers: { Authorization: 'Bearer $TILLR_HOOK_TOKEN' },
    allowedEnvVars: ['TILLR_HOOK_TOKEN'],
  });
  return {
    hooks: {
      PreToolUse: [
        // Each tool matches exactly one entry. Most only need a quick policy decision.
        { matcher: '^(?!(AskUserQuestion|Bash)$|mcp__).*', hooks: [hook(30)] },
        // The GitHub guard may wait for a human answer (TILLR_MCP_TIMEOUT_MS per item) after its gh lookups.
        { matcher: '^(Bash$|mcp__)', hooks: [hook(3600)] },
        // AskUserQuestion blocks on a human answer, so the timeout must cover up to 4 questions x TILLR_MCP_TIMEOUT_MS.
        { matcher: 'AskUserQuestion', hooks: [hook(3600)] },
      ],
    },
    httpHookAllowedEnvVars: ['TILLR_HOOK_TOKEN'],
  };
}

export const AGY_HOOK_KEY = 'tillr-questions';

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeHooksJsonAtomic(filePath: string, data: Record<string, unknown>, existingMode: number | null): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: existingMode ?? 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function resolveAgyHookScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const adjacent = path.join(here, 'tillrMcp', 'agyHookCli.js');
  if (fs.existsSync(adjacent)) return adjacent;
  const distCandidate = path.resolve(here, '..', 'dist', 'tillrMcp', 'agyHookCli.js');
  if (fs.existsSync(distCandidate)) return distCandidate;
  return adjacent;
}

/**
 * Installs tillr's PreToolUse hook entry under the named key `tillr-questions` in
 * `~/.gemini/config/hooks.json`. Verified agy format:
 * `{ "<key>": { PreToolUse: [{ matcher, hooks: [{ type: "command", command, timeout }] }] } }`.
 * Unrelated top-level keys are preserved, and malformed/non-object files are never overwritten.
 */
export function ensureAgyHooks(options?: {
  homeDir?: string;
  nodePath?: string;
  scriptPath?: string;
  sea?: boolean;
  platform?: NodeJS.Platform;
}): boolean {
  const homeDir = options?.homeDir ?? os.homedir();
  const nodePath = options?.nodePath ?? process.execPath;
  const scriptPath = options?.scriptPath ?? resolveAgyHookScriptPath();
  const sea = options?.sea ?? isNodeSea();
  const platform = options?.platform ?? process.platform;
  const filePath = path.join(homeDir, '.gemini', 'config', 'hooks.json');

  let command: string;
  if (sea) {
    if (!fs.existsSync(nodePath)) {
      console.warn(`[tillr] SEA binary not found at ${nodePath}; skipping agy hook install`);
      return false;
    }
    command =
      platform !== 'win32'
        ? `if [ -n "$TILLR_HOOK_URL" ] && [ -n "$TILLR_HOOK_TOKEN" ] && [ -x ${shQuote(nodePath)} ]; then ${shQuote(nodePath)} agy-hook; else printf '{}'; fi`
        : // On Windows, agy user hooks fail open if the command cannot run.
          `${JSON.stringify(nodePath)} agy-hook`;
  } else {
    if (!fs.existsSync(scriptPath)) {
      console.warn(`[tillr] agy hook script not found at ${scriptPath}; skipping agy hook install`);
      return false;
    }
    command =
      platform !== 'win32'
        ? `if [ -n "$TILLR_HOOK_URL" ] && [ -n "$TILLR_HOOK_TOKEN" ] && [ -f ${shQuote(scriptPath)} ]; then ${shQuote(nodePath)} ${shQuote(scriptPath)}; else printf '{}'; fi`
        : // On Windows, agy user hooks fail open if the command cannot run.
          `${JSON.stringify(nodePath)} ${JSON.stringify(scriptPath)}`;
  }

  const desired = {
    PreToolUse: [
      {
        matcher: 'ask_question|ask_user_question',
        hooks: [
          {
            type: 'command',
            command,
            timeout: 3600,
          },
        ],
      },
    ],
  };

  let existing: Record<string, unknown> = {};
  let existingMode: number | null = null;
  try {
    existingMode = fs.statSync(filePath).mode & 0o777;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(`[tillr] ${filePath} is not a JSON object; skipping agy hook install`);
      return false;
    }
    existing = parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[tillr] failed to parse ${filePath}; skipping agy hook install:`, (err as Error).message);
      return false;
    }
  }

  if (JSON.stringify(existing[AGY_HOOK_KEY]) === JSON.stringify(desired)) {
    return false;
  }

  const next = { ...existing, [AGY_HOOK_KEY]: desired };
  writeHooksJsonAtomic(filePath, next, existingMode);
  return true;
}

/** Removes only tillr's `tillr-questions` key from `~/.gemini/config/hooks.json`. */
export function removeAgyHooks(homeDir: string = os.homedir()): boolean {
  const filePath = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  let existing: Record<string, unknown>;
  let existingMode: number | null = null;
  try {
    existingMode = fs.statSync(filePath).mode & 0o777;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(`[tillr] ${filePath} is not a JSON object; skipping agy hook removal`);
      return false;
    }
    existing = parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    console.warn(`[tillr] failed to parse ${filePath}; skipping agy hook removal:`, (err as Error).message);
    return false;
  }

  if (!(AGY_HOOK_KEY in existing)) return false;
  const next = { ...existing };
  delete next[AGY_HOOK_KEY];
  writeHooksJsonAtomic(filePath, next, existingMode);
  return true;
}

export function buildClaudeHooksOnlySettings(tillrHookUrl: string): string {
  return JSON.stringify(claudeHookSettings(tillrHookUrl));
}

/**
 * Value for `claude --settings` that keeps the fixed context of a chat small: no claude.ai
 * connectors and no skills/plugins synced from claude.ai, unless the user enabled them in
 * `~/.claude/settings.json` or picked the connectors for this chat through `enabledMcps`.
 */
export function buildClaudeSessionSettings(
  enabledMcps?: string[],
  homeDir: string = os.homedir(),
  tillrHookUrl?: string,
  skillsOff: string[] = [],
): string {
  const settings = readJsonSync(claudeSettingsPath(homeDir));
  const connectors = enabledMcps
    ? enabledMcps.includes(CLAUDE_AI_CONNECTORS_ID)
    : connectorsEnabled(settings);
  const out: Record<string, unknown> = { env: { [CONNECTORS_ENV]: String(connectors) } };
  for (const key of ['syncClaudeAiSkills', 'syncClaudeAiPlugins']) {
    if (settings[key] === undefined) out[key] = false;
  }
  if (enabledMcps && connectors) {
    // --strict-mcp-config would drop the connectors too, so deny the unselected servers instead.
    out.deniedMcpServers = listClaudeMcpsSync(homeDir)
      .filter((mcp) => !enabledMcps.includes(mcp.id))
      .map((mcp) => ({ serverName: mcp.id }));
  }
  // Merged over the user's own skillOverrides for this session only.
  if (skillsOff.length > 0) out.skillOverrides = Object.fromEntries(skillsOff.map((name) => [name, 'off']));
  if (tillrHookUrl) Object.assign(out, claudeHookSettings(tillrHookUrl));
  return JSON.stringify(out);
}

function readJsonSync(filePath: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Lenient reader (comments, trailing commas) matching how toggleClaudeSkill parses settings.json. */
function readJsoncSync(filePath: string): Record<string, unknown> {
  try {
    const parsed = parseJsonc(fs.readFileSync(filePath, 'utf8'), [], { allowTrailingComma: true });
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function readJsonAsync(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function writeJsonAtomic(filePath: string, data: Record<string, unknown>): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(tmpPath, filePath);
}

export function listAgyMcpsSync(homeDir: string = os.homedir()): ExtensionItem[] {
  const cfg = readJsonSync(geminiSettingsPath(homeDir));
  const servers = cfg.mcpServers;
  if (!servers || typeof servers !== 'object') return [];
  return Object.entries(servers as Record<string, Record<string, unknown>>)
    .filter(([, v]) => v && typeof v === 'object')
    .map(([name, v]) => ({
      id: name,
      name,
      enabled: v.disabled !== true,
      source: 'native' as const,
      origin: '~/.gemini/settings.json',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listClaudeMcpsSync(homeDir: string = os.homedir()): ExtensionItem[] {
  const claudeJson = readJsonSync(claudeJsonPath(homeDir));
  const settings = readJsonSync(claudeSettingsPath(homeDir));
  const denied = new Set<string>();
  if (Array.isArray(settings.deniedMcpServers)) {
    for (const entry of settings.deniedMcpServers) {
      if (entry && typeof entry === 'object' && typeof (entry as { serverName?: unknown }).serverName === 'string') {
        denied.add((entry as { serverName: string }).serverName);
      }
    }
  }
  const servers =
    claudeJson.mcpServers && typeof claudeJson.mcpServers === 'object'
      ? (claudeJson.mcpServers as Record<string, Record<string, unknown>>)
      : {};
  const local = Object.entries(servers)
    .filter(([, v]) => v && typeof v === 'object')
    .map(([name]) => ({
      id: name,
      name,
      enabled: !denied.has(name),
      source: 'native' as const,
      origin: '~/.claude.json',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...local,
    {
      id: CLAUDE_AI_CONNECTORS_ID,
      name: 'claude.ai connectors',
      enabled: connectorsEnabled(settings),
      source: 'claude.ai' as const,
    },
  ];
}

async function listAgyPlugins(
  env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: '0' },
): Promise<ExtensionItem[]> {
  try {
    const { stdout } = await execFileAsync('agy', ['plugin', 'list', '--json'], {
      timeout: 15_000,
      env,
    });
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object' && typeof p.name === 'string'))
      .map((p) => {
        const skillsCount = Array.isArray(p.skills) ? p.skills.length : 0;
        const agentsCount = Array.isArray(p.agents) ? p.agents.length : 0;
        const parts: string[] = [];
        if (skillsCount > 0) parts.push(`${skillsCount} skills`);
        if (agentsCount > 0) parts.push(`${agentsCount} agents`);
        return {
          id: String(p.name),
          name: String(p.name),
          enabled: p.enabled !== false,
          source: 'plugin' as const,
          ...(parts.length > 0 ? { summary: parts.join(', ') } : {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function listClaudePlugins(
  env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: '0' },
): Promise<ExtensionItem[]> {
  try {
    const { stdout } = await execFileAsync('claude', ['plugin', 'list', '--json'], {
      timeout: 15_000,
      env,
    });
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object' && typeof p.id === 'string'))
      // Skip purely cosmetic/internal builtin UI plugins to keep the token-saving list clean
      .filter((p) => {
        const id = String(p.id);
        const cat = typeof p.category === 'string' ? p.category : '';
        return !(id.endsWith('@builtin') && (cat === 'interface' || cat === 'notices' || cat === 'background' || cat === 'security'));
      })
      .map((p) => {
        const id = String(p.id);
        const name = typeof p.displayName === 'string' && p.displayName.trim()
          ? p.displayName.trim()
          : id.split('@')[0] || id;
        const summary = typeof p.summary === 'string' && p.summary.trim()
          ? p.summary.trim()
          : typeof p.scope === 'string'
            ? p.scope
            : undefined;
        return {
          id,
          name,
          enabled: p.enabled === true,
          source: 'plugin' as const,
          ...(summary ? { summary } : {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// ---- opencode global MCP servers (~/.config/opencode/opencode.json[c]) ----

const OPENCODE_DISABLED_SUMMARY = 'Disabled globally';

interface OpencodeConfigFile {
  file: string;
  /** null when the file does not exist. */
  text: string | null;
  /** Server name -> disabled flag, from own properties only. */
  servers: Map<string, boolean>;
  parseOk: boolean;
}

function opencodeConfigPaths(homeDir: string): string[] {
  const dir = path.join(homeDir, '.config', 'opencode');
  return [path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc')];
}

function parseOpencodeConfig(file: string, text: string | null): OpencodeConfigFile {
  const servers = new Map<string, boolean>();
  if (text === null) return { file, text, servers, parseOk: true };
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !root) {
    // An empty file is not an error worth blocking on, but a broken one is.
    return { file, text, servers, parseOk: text.trim() === '' };
  }
  const node = findNodeAtLocation(root, ['mcp', 'servers']);
  if (node && node.type === 'object') {
    for (const prop of node.children ?? []) {
      const [key, value] = (prop.children ?? []) as [JsonNode | undefined, JsonNode | undefined];
      if (!key || typeof key.value !== 'string' || !value || value.type !== 'object') continue;
      const disabled = findNodeAtLocation(value, ['disabled']);
      servers.set(key.value, disabled?.type === 'boolean' && disabled.value === true);
    }
  }
  return { file, text, servers, parseOk: true };
}

function readOpencodeConfigs(homeDir: string): OpencodeConfigFile[] {
  return opencodeConfigPaths(homeDir).map((file) => {
    let text: string | null = null;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      text = null;
    }
    return parseOpencodeConfig(file, text);
  });
}

export function listOpencodeMcpsSync(homeDir: string = os.homedir()): ExtensionItem[] {
  const merged = new Map<string, boolean>();
  // opencode.jsonc is read last so that it wins over opencode.json.
  for (const cfg of readOpencodeConfigs(homeDir)) {
    for (const [name, disabled] of cfg.servers) merged.set(name, disabled);
  }
  return [...merged.entries()]
    .map(([name, disabled]) => ({
      id: name,
      name,
      enabled: !disabled,
      source: 'native' as const,
      origin: '~/.config/opencode',
      ...(disabled ? { summary: OPENCODE_DISABLED_SUMMARY } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function toggleOpencodeMcp(id: string, enabled: boolean, homeDir: string): Promise<void> {
  const configs = readOpencodeConfigs(homeDir);
  const bad = configs.find((c) => !c.parseOk);
  if (bad) throw new Error(`Cannot parse ${bad.file}; refusing to modify it`);
  // The .jsonc file wins when it defines the server.
  const target = [...configs].reverse().find((c) => c.servers.has(id));
  if (!target || target.text === null) throw new Error(`MCP server not found: ${id}`);
  const edits = modify(
    target.text,
    ['mcp', 'servers', id, 'disabled'],
    enabled ? undefined : true,
    { formattingOptions: { insertSpaces: true, tabSize: 2 } },
  );
  const next = applyEdits(target.text, edits);
  if (next === target.text) return;
  // Follow a symlink so that the link itself is kept, and keep the file mode.
  const real = await fsp.realpath(target.file);
  const mode = (await fsp.stat(real)).mode & 0o777;
  const tmpPath = `${real}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, next, { mode });
    await fsp.chmod(tmpPath, mode);
    await fsp.rename(tmpPath, real);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true });
    throw err;
  }
}

// ---- skills ----

const CLAUDE_SKILLS_ORIGIN = '~/.claude/skills';

function claudeSkillOverrides(settings: Record<string, unknown>): Record<string, unknown> {
  const o = settings.skillOverrides;
  return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
}

export function listClaudeSkillsSync(homeDir: string = os.homedir()): ExtensionItem[] {
  const root = path.join(homeDir, '.claude', 'skills');
  const overrides = claudeSkillOverrides(readJsoncSync(claudeSettingsPath(homeDir)));
  const items: ExtensionItem[] = readSkillDir(root).map(({ name, description }) => ({
    id: name,
    name,
    enabled: overrides[name] !== 'off',
    source: 'native',
    origin: CLAUDE_SKILLS_ORIGIN,
    ...(description ? { summary: truncateSummary(description) } : {}),
  }));
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

/** Parses `gemini skills list --all`: `name [Enabled|Disabled]` headers followed by Description/Location lines. */
export function parseGeminiSkillsList(stdout: string, homeDir: string = os.homedir()): ExtensionItem[] {
  const items: ExtensionItem[] = [];
  let current: ExtensionItem | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const head = /^(\S+) \[(Enabled|Disabled)\](.*)$/.exec(line);
    if (head) {
      // Built-ins are not listed, but their lines must not leak into the previous skill.
      current = head[3].includes('[Built-in]')
        ? null
        : { id: head[1], name: head[1], enabled: head[2] === 'Enabled', source: 'native' };
      if (current) items.push(current);
      continue;
    }
    if (!current) continue;
    const desc = /^\s+Description:\s*(.*)$/.exec(line);
    if (desc && desc[1].trim()) current.summary = truncateSummary(desc[1]);
    const loc = /^\s+Location:\s*(.*)$/.exec(line);
    if (loc) {
      let origin = loc[1].trim().replace(/[\\/]SKILL\.md$/, '');
      if (origin === homeDir) origin = '~';
      else if (origin.startsWith(homeDir + path.sep) || origin.startsWith(`${homeDir}/`)) origin = `~${origin.slice(homeDir.length)}`;
      current.origin = origin;
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

function geminiEnv(homeDir: string, env?: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...(env ?? process.env), FORCE_COLOR: '0', HOME: homeDir };
}

/** Runs the gemini CLI; injectable so tests never spawn the real binary. */
export type GeminiRunner = (
  args: string[],
  options: { env: Record<string, string | undefined>; timeout: number },
) => Promise<{ stdout: string }>;

const defaultGeminiRunner: GeminiRunner = (args, options) => execFileAsync('gemini', args, options);

export interface ExtensionsOptions {
  /** Shared skills turned off for every engine. */
  disabledSkills?: readonly string[];
  /** List skills even where that spawns a CLI (agy). Claude skills are a cheap fs read and always listed. */
  includeSkills?: boolean;
  runGemini?: GeminiRunner;
}

const GEMINI_TIMEOUT_MS = 8_000;

async function listAgySkills(
  homeDir: string,
  env?: Record<string, string | undefined>,
  run: GeminiRunner = defaultGeminiRunner,
): Promise<ExtensionItem[]> {
  try {
    const { stdout } = await run(['skills', 'list', '--all'], {
      timeout: GEMINI_TIMEOUT_MS,
      env: geminiEnv(homeDir, env),
    });
    return parseGeminiSkillsList(stdout, homeDir);
  } catch {
    return [];
  }
}

async function toggleClaudeSkill(id: string, enabled: boolean, homeDir: string): Promise<void> {
  const file = claudeSettingsPath(homeDir);
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    text = '';
  }
  if (!listClaudeSkillsSync(homeDir).some((s) => s.id === id)) throw new Error(`Skill not found: ${id}`);
  const errors: ParseError[] = [];
  if (text.trim() !== '') {
    const root = parseTree(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || root?.type !== 'object') throw new Error(`Cannot parse ${file}; refusing to modify it`);
  } else {
    text = '{}\n';
  }
  const edits = modify(text, ['skillOverrides', id], enabled ? undefined : 'off', {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
  });
  let next = applyEdits(text, edits);
  // Drop an emptied skillOverrides object so enabling everything leaves the file as it was.
  const after = parseTree(next);
  const node = after ? findNodeAtLocation(after, ['skillOverrides']) : undefined;
  if (node && node.type === 'object' && (node.children?.length ?? 0) === 0) {
    next = applyEdits(next, modify(next, ['skillOverrides'], undefined, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
  }
  if (next === text) return;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = (await fsp.stat(file)).mode & 0o777;
  } catch {
    // New file.
  }
  const tmpPath = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmpPath, next, { mode });
    await fsp.rename(tmpPath, file);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true });
    throw err;
  }
}

const SKILL_SELECTION: Record<AgentType, NonNullable<ExtensionsResponse['skillSelection']>> = {
  claude: 'each',
  opencode: 'each',
  codex: 'each',
  native: 'each',
  agy: 'all',
  copilot: 'all',
  kimi: 'none',
  grok: 'none',
  mistral: 'none',
};

export async function listExtensions(
  agent: AgentType,
  homeDir: string = os.homedir(),
  env?: Record<string, string | undefined>,
  options: ExtensionsOptions = {},
): Promise<ExtensionsResponse> {
  const result = await readExtensions(agent, homeDir, env, options);
  return { ...result, skillSelection: SKILL_SELECTION[agent] };
}

async function readExtensions(
  agent: AgentType,
  homeDir: string = os.homedir(),
  env?: Record<string, string | undefined>,
  options: ExtensionsOptions = {},
): Promise<ExtensionsResponse> {
  if (agent === 'opencode') {
    return { agent, mcps: listOpencodeMcpsSync(homeDir), plugins: [], skills: mergeSharedSkills(agent, [], homeDir, undefined, options.disabledSkills, env) };
  }
  if (agent === 'codex' || agent === 'copilot' || agent === 'kimi' || agent === 'grok' || agent === 'mistral' || agent === 'native') {
    return { agent, mcps: [], plugins: [], skills: mergeSharedSkills(agent, [], homeDir, undefined, options.disabledSkills, env) };
  }
  if (agent === 'agy') {
    const [mcps, plugins, skills] = await Promise.all([
      Promise.resolve(listAgyMcpsSync(homeDir)),
      listAgyPlugins(env),
      options.includeSkills ? listAgySkills(homeDir, env, options.runGemini) : Promise.resolve(undefined),
    ]);
    return { agent, mcps, plugins, ...(skills ? { skills: mergeSharedSkills(agent, skills, homeDir, undefined, options.disabledSkills, env) } : {}) };
  }
  const [mcps, plugins] = await Promise.all([
    Promise.resolve(listClaudeMcpsSync(homeDir)),
    listClaudePlugins(env),
  ]);
  // The catalog (the only caller asking for skills) also creates the missing links.
  const failures = options.includeSkills ? linkClaudeSkills(homeDir, process.platform, options.disabledSkills) : undefined;
  return { agent, mcps, plugins, skills: mergeSharedSkills(agent, listClaudeSkillsSync(homeDir), homeDir, failures, options.disabledSkills, env) };
}

export async function toggleExtension(
  req: ToggleExtensionRequest,
  homeDir: string = os.homedir(),
  env?: Record<string, string | undefined>,
  options: ExtensionsOptions = {},
): Promise<ExtensionsResponse> {
  if (!isValidExtensionId(req.id)) {
    throw new Error('Invalid extension id');
  }
  if (req.agent === 'opencode') {
    if (req.kind !== 'mcp') throw new Error(`${req.kind === 'skill' ? 'Skills' : 'Plugins'} are not supported for opencode`);
    await toggleOpencodeMcp(req.id, req.enabled, homeDir);
    return listExtensions('opencode', homeDir, env, { disabledSkills: options.disabledSkills });
  }
  if (req.agent === 'codex' || req.agent === 'copilot' || req.agent === 'kimi' || req.agent === 'grok' || req.agent === 'mistral' || req.agent === 'native') {
    throw new Error(
      req.agent === 'native'
        ? 'Extensions are not supported for native'
        : `Extensions are not yet supported for ${req.agent}`,
    );
  }

  if (req.kind === 'skill') {
    if (req.agent === 'agy') {
      await (options.runGemini ?? defaultGeminiRunner)(['skills', req.enabled ? 'enable' : 'disable', req.id], {
        timeout: GEMINI_TIMEOUT_MS,
        env: geminiEnv(homeDir, env),
      });
    } else {
      await toggleClaudeSkill(req.id, req.enabled, homeDir);
    }
    return listExtensions(req.agent, homeDir, env, { ...options, includeSkills: true });
  }

  if (req.kind === 'plugin') {
    const bin = req.agent === 'agy' ? 'agy' : 'claude';
    const sub = req.enabled ? 'enable' : 'disable';
    await execFileAsync(bin, ['plugin', sub, req.id], {
      timeout: 20_000,
      env: env ?? { ...process.env, FORCE_COLOR: '0' },
    });
    return listExtensions(req.agent, homeDir, env, { disabledSkills: options.disabledSkills });
  }

  // kind === 'mcp'
  if (req.agent === 'agy') {
    const filePath = geminiSettingsPath(homeDir);
    const cfg = await readJsonAsync(filePath);
    const servers = (cfg.mcpServers && typeof cfg.mcpServers === 'object'
      ? { ...(cfg.mcpServers as Record<string, Record<string, unknown>>) }
      : {});
    const existing = servers[req.id];
    if (!existing || typeof existing !== 'object') {
      throw new Error(`MCP server not found: ${req.id}`);
    }
    const updated = { ...existing };
    if (req.enabled) {
      delete updated.disabled;
    } else {
      updated.disabled = true;
    }
    servers[req.id] = updated;
    await writeJsonAtomic(filePath, { ...cfg, mcpServers: servers });
    return listExtensions('agy', homeDir, env, { disabledSkills: options.disabledSkills });
  }

  // claude global MCP toggle via deniedMcpServers in ~/.claude/settings.json
  const filePath = claudeSettingsPath(homeDir);
  const settings = await readJsonAsync(filePath);
  if (req.id === CLAUDE_AI_CONNECTORS_ID) {
    const env = { ...settingsEnv(settings), [CONNECTORS_ENV]: String(req.enabled) };
    await writeJsonAtomic(filePath, { ...settings, env });
    return listExtensions('claude', homeDir, env, { disabledSkills: options.disabledSkills });
  }
  const current = Array.isArray(settings.deniedMcpServers)
    ? (settings.deniedMcpServers as Array<{ serverName?: string }>)
    : [];
  const filtered = current.filter((entry) => entry?.serverName !== req.id);
  if (!req.enabled) {
    filtered.push({ serverName: req.id });
  }
  await writeJsonAtomic(filePath, { ...settings, deniedMcpServers: filtered });
  return listExtensions('claude', homeDir, env, { disabledSkills: options.disabledSkills });
}

/**
 * Writes a 0600 temp JSON file containing a per-session MCP override so CLI
 * arguments never expose MCP env secrets in process listings (`ps`).
 *
 * - For `agy`: mirrors all servers from `~/.gemini/settings.json` with
 *   `disabled: !enabledSet.has(name)` for passing to `agy --settings <file>`.
 * - For `claude`: includes only the servers in `enabledMcps` from `~/.claude.json`
 *   for passing to `claude --strict-mcp-config --mcp-config <file>`.
 */
export function writeSessionMcpOverride(
  agent: AgentType,
  enabledMcps: string[],
  homeDir: string = os.homedir(),
): string | null {
  if (agent === 'codex' || agent === 'copilot' || agent === 'kimi' || agent === 'grok' || agent === 'mistral' || agent === 'opencode' || agent === 'native') return null;
  const enabledSet = new Set(enabledMcps);
  const outServers: Record<string, Record<string, unknown>> = {};

  if (agent === 'agy') {
    const cfg = readJsonSync(geminiSettingsPath(homeDir));
    const servers = cfg.mcpServers;
    if (!servers || typeof servers !== 'object') return null;
    for (const [name, entry] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
      if (!entry || typeof entry !== 'object') continue;
      const copy: Record<string, unknown> = { ...entry };
      if (enabledSet.has(name)) {
        delete copy.disabled;
      } else {
        copy.disabled = true;
      }
      outServers[name] = copy;
    }
    if (Object.keys(outServers).length === 0) return null;
  } else {
    if (enabledMcps.length === 0) return null;
    const cfg = readJsonSync(claudeJsonPath(homeDir));
    const servers = cfg.mcpServers;
    if (!servers || typeof servers !== 'object') return null;
    for (const [name, entry] of Object.entries(servers as Record<string, Record<string, unknown>>)) {
      if (enabledSet.has(name) && entry && typeof entry === 'object') {
        outServers[name] = entry;
      }
    }
    if (Object.keys(outServers).length === 0) return null;
  }

  const dir = path.join(os.tmpdir(), 'tillr-mcp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = crypto
    .createHash('sha256')
    .update(`${agent}:${[...enabledSet].sort().join(',')}`)
    .digest('hex')
    .slice(0, 16);
  const filePath = path.join(dir, `${agent}-${hash}.json`);
  fs.writeFileSync(filePath, JSON.stringify({ mcpServers: outServers }), { mode: 0o600 });
  return filePath;
}
