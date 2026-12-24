import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export interface ShellSpec {
  command: string;
  /** Arguments placed before the command string. */
  args: string[];
  /** Human-readable name for tool descriptions. */
  label: string;
}

export interface ShellDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
}

function isFileSync(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/** POSIX: `bash -lc`. Windows: Git Bash when installed (never the WSL stub), else PowerShell. */
export function resolveShell(deps: ShellDeps = {}): ShellSpec {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { command: 'bash', args: ['-lc'], label: 'bash' };
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? isFileSync;
  const w = path.win32;
  const candidates: string[] = [];
  for (const v of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const base = envGet(env, v);
    if (base) candidates.push(w.join(base, 'Git', 'bin', 'bash.exe'));
  }
  for (const dir of (envGet(env, 'PATH') ?? '').split(';')) {
    const d = dir.replace(/^"|"$/g, '');
    if (!d) continue;
    const p = w.join(d, 'bash.exe');
    // System32\bash.exe is the WSL launcher, which runs commands in a Linux VM with different paths.
    if (/\\windows\\system32\\bash\.exe$/i.test(p)) continue;
    candidates.push(p);
  }
  const bash = candidates.find(exists);
  if (bash) return { command: bash, args: ['-lc'], label: 'Git Bash' };
  return { command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command'], label: 'PowerShell' };
}

type Killable = { pid?: number; kill(sig?: NodeJS.Signals): boolean };

/** Resolves once taskkill has finished (or failed / timed out), so callers can wait for the tree to be gone. */
function taskkillTree(child: Killable, spawnFn: typeof spawn): Promise<void> {
  const safeKill = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  };
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5000);
    timer.unref();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const tk = spawnFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      tk.on('error', () => {
        safeKill();
        done();
      });
      tk.on('close', done);
    } catch {
      safeKill();
      done();
    }
  });
}

/**
 * Kills a child and its descendants: process group on POSIX (synchronous), `taskkill /T /F` on Windows, where the
 * returned promise resolves once taskkill has exited.
 */
export function killProcessTree(child: Killable, platform: NodeJS.Platform = process.platform, spawnFn: typeof spawn = spawn): Promise<void> | void {
  if (!child.pid) return;
  if (platform === 'win32') return taskkillTree(child, spawnFn);
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * Sends a signal to a child. POSIX: plain `child.kill(signal)` (unchanged). Windows has no signals, and behind a
 * .cmd shim the child is cmd.exe, so the whole tree is taken down with taskkill instead.
 */
export function killChild(
  child: Killable | null | undefined,
  signal: NodeJS.Signals = 'SIGTERM',
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): Promise<void> | void {
  if (!child) return;
  if (platform === 'win32' && child.pid) return taskkillTree(child, spawnFn);
  child.kill(signal);
}
