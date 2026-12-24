import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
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
    return candidates(command).find(isFile);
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

/**
 * Prepares a spawn target. Non-win32: unchanged. win32: `.exe`/`.com` resolved from PATH+PATHEXT are spawned
 * directly; `.cmd`/`.bat` (npm shims) go through `cmd.exe /d /s /c` with metacharacter-safe quoting.
 */
export function resolveSpawnTarget(command: string, args: string[], deps: ResolveDeps = {}): SpawnTarget {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { command, args };
  const env = deps.env ?? process.env;
  const resolved = resolveWin32Executable(command, deps);
  if (!resolved) return { command, args, windowsHide: true };
  const ext = path.win32.extname(resolved).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') return { command: resolved, args, windowsHide: true };
  const line = [escapeCmdCommand(resolved), ...args.map((a) => escapeCmdArgument(a, true))].join(' ');
  return {
    command: envGet(env, 'ComSpec') || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
    windowsHide: true,
  };
}

function spawnCommandImpl(command: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  const t = resolveSpawnTarget(command, args, { env: options.env });
  if (process.platform !== 'win32') return spawn(command, args, options);
  return spawn(t.command, t.args, {
    ...options,
    windowsHide: true,
    ...(t.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** Drop-in for `child_process.spawn` (args and options required) that applies resolveSpawnTarget; identity on POSIX. */
export const spawnCommand = spawnCommandImpl as unknown as typeof spawn;
