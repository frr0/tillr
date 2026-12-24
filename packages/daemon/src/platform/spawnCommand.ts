import { spawn } from 'node:child_process';
import type {
  ChildProcess,
  ChildProcessByStdio,
  SpawnOptions,
  SpawnOptionsWithStdioTuple,
  StdioNull,
  StdioPipe,
} from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';

export interface SpawnTarget {
  command: string;
  args: string[];
  /** Set on win32 when the argument string is pre-quoted for cmd.exe and must not be re-quoted by libuv. */
  windowsVerbatimArguments?: boolean;
  /** Always true on win32 so agent children never flash a console window. */
  windowsHide?: boolean;
}

export interface ResolveDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isFile?: (p: string) => boolean;
  /** Reads a small text file (npm shim); undefined when unreadable. */
  readFile?: (p: string) => string | undefined;
  /** Base for relative commands that contain a path separator. */
  cwd?: string;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
// cmd.exe metacharacters (same set as cross-spawn): they must be caret-escaped outside of quotes.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Resolves a bare command through PATH + PATHEXT the way cmd.exe would; undefined when nothing matches. */
export function resolveWin32Executable(command: string, deps: ResolveDeps = {}): string | undefined {
  const env = deps.env ?? process.env;
  const isFile = deps.isFile ?? defaultIsFile;
  const w = path.win32;
  const exts = (envGet(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').filter(Boolean).map((e) => e.toLowerCase());
  const hasExt = exts.includes(w.extname(command).toLowerCase());
  const candidates = (base: string) => (hasExt ? [base] : []).concat(exts.map((e) => base + e));
  if (/[\\/]/.test(command) || w.isAbsolute(command)) {
    const full = deps.cwd ? w.resolve(deps.cwd, command) : command;
    return candidates(full).find(isFile);
  }
  const dirs = (envGet(env, 'PATH') ?? '').split(';').map((d) => d.replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    const hit = candidates(w.join(dir, command)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

/** Escapes one argument for cmd.exe /d /s /c; `doubleEscape` is for batch files that re-expand `%*`. */
export function escapeCmdArgument(arg: string, doubleEscape: boolean): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Arguments containing line breaks cannot be passed to a .cmd/.bat command on Windows.');
  }
  let out = arg.replace(/(\\*)"/g, '$1$1\\"'); // backslashes before a quote are doubled, the quote is escaped
  out = out.replace(/(\\*)$/, '$1$1'); // trailing backslashes must not escape the closing quote
  out = `"${out}"`;
  out = out.replace(CMD_META, '^$1');
  return doubleEscape ? out.replace(CMD_META, '^$1') : out;
}

export function escapeCmdCommand(command: string): string {
  if (/[\r\n\0]/.test(command)) throw new Error('Invalid command path.');
  return command.replace(CMD_META, '^$1');
}

function defaultReadFile(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Recognises an npm cmd-shim (`... "%dp0%\\node_modules\\x\\bin\\x" %*`) and returns the node invocation it wraps,
 * so the script can be spawned without cmd.exe (no metacharacter or line-break limits). undefined for anything else.
 */
export function parseNpmShim(shimPath: string, deps: ResolveDeps = {}): { node: string; script: string } | undefined {
  const w = path.win32;
  const isFile = deps.isFile ?? defaultIsFile;
  const text = (deps.readFile ?? defaultReadFile)(shimPath);
  if (!text || text.length > 8192) return undefined;
  const dir = w.dirname(shimPath);
  const dp0 = '%(?:~dp0|dp0%)\\\\?';
  const progIsNode = /set\s+"?_prog=(?:node|%(?:~dp0|dp0%)\\?node\.exe)"?\s*$/im.test(text);
  // Only a node invocation is unwrapped: `"%_prog%"` (with _prog set to node) or a literal node / node.exe.
  const invoker = `(?:"%_prog%"|"${dp0}node\\.exe"|(?<![\\w.\\\\/])"?node(?:\\.exe)?"?)`;
  const re = new RegExp(`${invoker}\\s+"${dp0}([^"%]+)"\\s+%\\*`, 'gi');
  let script: string | undefined;
  for (const m of text.matchAll(re)) {
    if (m[0].toLowerCase().startsWith('"%_prog%"') && !progIsNode) continue;
    const rel = m[1];
    const ext = w.extname(rel).toLowerCase();
    const ok = ['.js', '.cjs', '.mjs'].includes(ext) || (ext === '' && /(^|[\\/])node_modules[\\/]/i.test(rel));
    if (ok) script = w.join(dir, rel);
  }
  if (!script || !isFile(script)) return undefined;
  const local = w.join(dir, 'node.exe');
  const node = /%(?:~dp0|dp0%)\\?node\.exe/i.test(text) && isFile(local) ? local : resolveWin32Executable('node', deps);
  return node ? { node, script } : undefined;
}

/**
 * Prepares a spawn target. Non-win32: unchanged. win32: `.exe`/`.com` resolved from PATH+PATHEXT are spawned
 * directly; npm cmd-shims are unwrapped to `node <script>`; other `.cmd`/`.bat` go through `cmd.exe /d /s /c` with metacharacter-safe quoting.
 */
export function resolveSpawnTarget(command: string, args: string[], deps: ResolveDeps = {}): SpawnTarget {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { command, args };
  const env = deps.env ?? process.env;
  const resolved = resolveWin32Executable(command, deps);
  if (!resolved) return { command, args, windowsHide: true };
  const ext = path.win32.extname(resolved).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') return { command: resolved, args, windowsHide: true };
  const shim = parseNpmShim(resolved, deps);
  if (shim) return { command: shim.node, args: [shim.script, ...args], windowsHide: true };
  const line = [escapeCmdCommand(resolved), ...args.map((a) => escapeCmdArgument(a, true))].join(' ');
  return {
    command: envGet(env, 'ComSpec') || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
    windowsHide: true,
  };
}

type Pipes<I extends StdioNull | StdioPipe> = SpawnOptionsWithStdioTuple<I, StdioPipe, StdioPipe>;

/** `child_process.spawn` for agent CLIs (args and options required): applies resolveSpawnTarget, identity on POSIX. */
export function spawnCommand(command: string, args: string[], options: Pipes<StdioPipe>): ChildProcessByStdio<Writable, Readable, Readable>;
export function spawnCommand(command: string, args: string[], options: Pipes<StdioNull>): ChildProcessByStdio<null, Readable, Readable>;
export function spawnCommand(command: string, args: string[], options: SpawnOptions): ChildProcess;
export function spawnCommand(command: string, args: string[], options: SpawnOptions): ChildProcess {
  if (process.platform !== 'win32') return spawn(command, args, options);
  const cwd = typeof options.cwd === 'string' ? options.cwd : undefined;
  const t = resolveSpawnTarget(command, args, { env: options.env, cwd });
  return spawn(t.command, t.args, {
    ...options,
    windowsHide: true,
    ...(t.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** Signature of spawnCommand, for injection seams (a plain `spawn` satisfies it). */
export type SpawnCommandFn = typeof spawnCommand;
