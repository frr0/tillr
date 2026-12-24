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

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/** POSIX: `bash -lc`. Windows: Git Bash when installed (never the WSL stub), else PowerShell. */
export function resolveShell(deps: ShellDeps = {}): ShellSpec {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { command: 'bash', args: ['-lc'], label: 'bash' };
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? fs.existsSync;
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

/** Kills a child and its descendants: process group on POSIX, `taskkill /T /F` on Windows. */
export function killProcessTree(child: { pid?: number; kill(sig?: NodeJS.Signals): boolean }, platform: NodeJS.Platform = process.platform): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      tk.on('error', () => child.kill('SIGKILL'));
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}
