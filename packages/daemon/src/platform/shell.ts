import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findMsysPs, listMsysProcesses, MsysTree } from './msysTree.js';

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

/**
 * Runs `taskkill /T /F` on the given PIDs. Resolves with its output once it has finished, failed or timed out, so
 * callers can wait for the tree to be gone.
 */
function taskkill(pids: number[], spawnFn: typeof spawn, onFailure: () => void): Promise<string> {
  return new Promise<string>((resolve) => {
    let output = '';
    let tk: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      tk?.kill();
      resolve(output);
    }, 5000);
    timer.unref();
    const done = () => {
      clearTimeout(timer);
      resolve(output);
    };
    try {
      const args = [...pids.flatMap((pid) => ['/PID', String(pid)]), '/T', '/F'];
      tk = spawnFn('taskkill', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      tk.stdout?.on('data', (d: Buffer) => { output += d.toString('latin1'); });
      tk.on('error', () => {
        onFailure();
        done();
      });
      tk.on('close', done);
    } catch {
      onFailure();
      done();
    }
  });
}

function taskkillTree(child: Killable, spawnFn: typeof spawn): Promise<string> {
  return taskkill([child.pid!], spawnFn, () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  });
}

const MAX_SURVIVOR_PASSES = 3;

/** `taskkill /T`, then the Git Bash descendants it cannot reach because their Windows parent has already exited. */
async function killGitBashTree(child: Killable, spawnFn: typeof spawn, psPath: string): Promise<void> {
  // The daemon itself may run under Git Bash: drop it from every listing so it can never be matched or killed.
  const list = async () => (await listMsysProcesses(psPath, spawnFn))?.filter((r) => r.winpid !== process.pid);
  // Must be taken before the kill: afterwards the shell is gone and nothing links it to its orphans.
  const before = await list();
  const output = await taskkillTree(child, spawnFn);
  if (!before) return;
  // taskkill's text is localized, so read only the numbers: every PID it names is a killed process or the parent of
  // one, and the only parent outside the tree is this process.
  const killed = new Set((output.match(/\d+/g) ?? []).map(Number));
  killed.delete(process.pid);
  // taskkill names nothing if the shell exited after the listing; it is still the root of the tree.
  killed.add(child.pid!);
  const tree = new MsysTree(before, killed);
  if (tree.empty) return;
  for (let pass = 0; pass < MAX_SURVIVOR_PASSES; pass++) {
    const now = await list();
    const survivors = tree.members(now ?? before.filter((r) => !killed.has(r.winpid)));
    if (survivors.length === 0) return;
    await taskkill(survivors.map((r) => r.winpid), spawnFn, () => {});
    if (!now) return;
  }
}

function defaultMsysPs(): string | null {
  const shell = resolveShell({ platform: 'win32' });
  return shell.label === 'Git Bash' ? findMsysPs(shell.command, isFileSync) : null;
}

/**
 * Kills a shell and its descendants: process group on POSIX (synchronous), `taskkill /T /F` on Windows, where the
 * returned promise resolves once the tree is gone. `msysPs` is Git Bash's `ps.exe`, or null when Git Bash is not used.
 */
export function killProcessTree(
  child: Killable,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
  msysPs: string | null = platform === 'win32' ? defaultMsysPs() : null,
): Promise<void> | void {
  if (!child.pid) return;
  if (platform === 'win32') {
    return msysPs ? killGitBashTree(child, spawnFn, msysPs) : taskkillTree(child, spawnFn).then(() => {});
  }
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
  if (platform === 'win32' && child.pid) return taskkillTree(child, spawnFn).then(() => {});
  child.kill(signal);
}
