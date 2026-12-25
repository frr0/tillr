import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { killProcessTree, resolveShell } from './platform/shell.js';

/**
 * Real PTY terminals for remote clients (the mobile app).
 *
 * The PTY is opened by a tiny Python helper using only the standard library (`pty`, `termios`),
 * so the daemon needs no native Node addon. The helper relays raw bytes between its stdin/stdout
 * and the PTY master, and reads resize commands (`R <rows> <cols>\n`) from fd 3.
 *
 * Where Python's `openpty` is unavailable (Windows) the native `tillr-pty` helper (portable-pty / ConPTY) is
 * used instead. It has no fd 3, so stdin carries frames: 1 type byte + u32 BE length + payload, where `D` is
 * input bytes and `R` is a resize (u16 BE rows, u16 BE cols).
 *
 * Terminals outlive WebSocket connections: output is kept in a bounded replay buffer so a phone
 * that reconnects (network switch, app backgrounded, sheet reopened) gets the screen back.
 */
const PTY_HELPER = String.raw`
import fcntl, os, select, signal, struct, sys, termios

cwd, shell, rows, cols = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
login = len(sys.argv) > 5 and sys.argv[5] == "login"

def set_size(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

master, slave = os.openpty()
set_size(master, rows, cols)
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for target in (0, 1, 2):
        os.dup2(slave, target)
    if slave > 2:
        os.close(slave)
    os.closerange(3, 256)
    try:
        os.chdir(cwd)
    except OSError:
        pass
    name = os.path.basename(shell)
    argv0 = "-" + name if login else name
    try:
        os.execvp(shell, [argv0])
    except OSError as e:
        os.write(2, ("tillr: cannot exec %s: %s\r\n" % (shell, e)).encode())
        os._exit(127)

os.close(slave)
signal.signal(signal.SIGPIPE, signal.SIG_DFL)

def write_all(fd, data):
    while data:
        n = os.write(fd, data)
        data = data[n:]

ctl_buf = b""
watch = [master, 0, 3]
while True:
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        write_all(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            try:
                os.killpg(pid, signal.SIGHUP)
            except OSError:
                pass
            break
        write_all(master, data)
    if 3 in ready:
        data = os.read(3, 4096)
        if not data:
            watch.remove(3)
        else:
            ctl_buf += data
            while b"\n" in ctl_buf:
                line, ctl_buf = ctl_buf.split(b"\n", 1)
                parts = line.split()
                if len(parts) == 3 and parts[0] == b"R":
                    try:
                        set_size(master, int(parts[1]), int(parts[2]))
                    except (ValueError, OSError):
                        pass

_, status = os.waitpid(pid, 0)
code = os.waitstatus_to_exitcode(status)
sys.exit(code if 0 <= code < 256 else 1)
`;

export interface TerminalInfo {
  id: string;
  cwd: string;
  shell: string;
  exited: boolean;
  exitCode: number | null;
}

export interface TerminalAttachment {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  detach(): void;
}

export interface TerminalListener {
  onData(chunk: Buffer): void;
  onExit(code: number | null): void;
}

export interface TerminalManagerOptions {
  /** Shell to run; defaults to `$SHELL` (or bash). */
  shell?: string;
  /** Start the shell as a login shell (`-zsh`), like terminal emulators do. Default true. */
  login?: boolean;
  python?: string;
  /**
   * PTY backend. Default: `native` on win32 or when `TILLR_PTY_HELPER` is set, else the Python helper.
   */
  backend?: 'python' | 'native';
  /** Path to the `tillr-pty` binary (native backend); defaults to `$TILLR_PTY_HELPER`, next to the daemon, then PATH. */
  helperPath?: string;
  /** Bytes of recent output kept for replay on reconnect. */
  replayBytes?: number;
  /** Terminals with no attached client for this long are killed. */
  idleTimeoutMs?: number;
  maxTerminals?: number;
}

interface TerminalEntry {
  info: TerminalInfo;
  child: ChildProcess;
  native: boolean;
  control: Writable | null;
  chunks: Buffer[];
  bufferedBytes: number;
  listeners: Set<TerminalListener>;
  detachedSince: number | null;
}

/** `$SHELL`, else the login shell from the passwd database (systemd units often lack `$SHELL`). */
function defaultShell(): string {
  const fromEnv = process.env.SHELL?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromPasswd = os.userInfo().shell?.trim();
    if (fromPasswd) return fromPasswd;
  } catch {
    // No passwd entry (containers); fall through.
  }
  return 'bash';
}

const HELPER_NAME = process.platform === 'win32' ? 'tillr-pty.exe' : 'tillr-pty';

/** Locates `tillr-pty`: explicit path, `$TILLR_PTY_HELPER`, next to the running executable, then PATH. */
export function findPtyHelper(explicit?: string): string | undefined {
  const isFile = (p: string) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const configured = explicit ?? process.env.TILLR_PTY_HELPER?.trim();
  if (configured) return isFile(configured) ? configured : undefined;
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir.replace(/^"|"$/g, ''), HELPER_NAME);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

/** Interactive arguments for the shell run under the native backend (no `-c`: the user types commands). */
function nativeShellArgs(shell: string, login: boolean): string[] {
  const name = path.basename(shell.replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (name === 'powershell' || name === 'pwsh') return ['-NoLogo'];
  if (name === 'cmd') return [];
  return login ? ['-l', '-i'] : ['-i'];
}

const clampDim = (n: number, fallback: number, max: number): number =>
  Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;

/** Stays well below the helper's 1 MiB frame limit. */
const MAX_DATA_FRAME = 64 * 1024;

function frame(type: 'D' | 'R', payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export class TerminalManager {
  private readonly terminals = new Map<string, TerminalEntry>();
  private readonly shell: string;
  private readonly login: boolean;
  private readonly python: string;
  private readonly native: boolean;
  private readonly helperPath: string | undefined;
  private readonly replayBytes: number;
  private readonly idleTimeoutMs: number;
  private readonly maxTerminals: number;
  private readonly reaper: ReturnType<typeof setInterval>;

  constructor(opts: TerminalManagerOptions = {}) {
    this.native = opts.backend
      ? opts.backend === 'native'
      : process.platform === 'win32' || Boolean(opts.helperPath ?? process.env.TILLR_PTY_HELPER?.trim());
    this.helperPath = opts.helperPath;
    this.shell = opts.shell ?? (this.native && process.platform === 'win32' ? resolveShell().command : defaultShell());
    this.login = opts.login ?? true;
    this.python = opts.python ?? 'python3';
    this.replayBytes = opts.replayBytes ?? 256 * 1024;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30 * 60_000;
    this.maxTerminals = opts.maxTerminals ?? 12;
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    this.reaper.unref();
  }

  create(cwd: string, cols: number, rows: number): TerminalInfo {
    if (this.terminals.size >= this.maxTerminals) {
      throw new Error(`Too many open terminals (max ${this.maxTerminals})`);
    }
    const c = clampDim(cols, 80, 500);
    const r = clampDim(rows, 24, 300);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'tillr',
    };
    for (const key of ['TMUX', 'TMUX_PANE', 'STY', 'WINDOW', 'COLUMNS', 'LINES']) {
      delete env[key];
    }
    let helper: string | undefined;
    if (this.native) {
      helper = findPtyHelper(this.helperPath);
      if (!helper) {
        throw new Error(
          `Terminal helper "${HELPER_NAME}" not found (set TILLR_PTY_HELPER or install it next to tillr-daemon)`,
        );
      }
    }
    const child = helper
      ? spawn(
          helper,
          ['--cols', String(c), '--rows', String(r), '--cwd', cwd, '--', this.shell, ...nativeShellArgs(this.shell, this.login)],
          { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
        )
      : spawn(
          this.python,
          ['-u', '-c', PTY_HELPER, cwd, this.shell, String(r), String(c), this.login ? 'login' : ''],
          { cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
        );
    const id = crypto.randomBytes(12).toString('hex');
    const entry: TerminalEntry = {
      info: { id, cwd, shell: path.basename(this.shell), exited: false, exitCode: null },
      child,
      native: Boolean(helper),
      control: (child.stdio[3] as Writable | null) ?? null,
      chunks: [],
      bufferedBytes: 0,
      listeners: new Set(),
      detachedSince: Date.now(),
    };
    this.terminals.set(id, entry);

    const push = (chunk: Buffer) => {
      entry.chunks.push(chunk);
      entry.bufferedBytes += chunk.length;
      while (entry.bufferedBytes > this.replayBytes && entry.chunks.length > 1) {
        entry.bufferedBytes -= entry.chunks.shift()!.length;
      }
      for (const l of entry.listeners) l.onData(chunk);
    };
    child.stdout?.on('data', push);
    child.stderr?.on('data', push); // helper errors (e.g. exec failure) surface in the terminal
    child.stdin?.on('error', () => {});
    entry.control?.on('error', () => {});
    const finish = (code: number | null) => {
      if (entry.info.exited) return;
      entry.info.exited = true;
      entry.info.exitCode = code;
      for (const l of entry.listeners) l.onExit(code);
    };
    child.on('exit', (code) => finish(code));
    child.on('error', (err) => {
      push(Buffer.from(`\r\ntillr: failed to start terminal helper (${helper ?? this.python}): ${err.message}\r\n`));
      finish(127);
    });
    return { ...entry.info };
  }

  get(id: string): TerminalInfo | undefined {
    const e = this.terminals.get(id);
    return e ? { ...e.info } : undefined;
  }

  /** Attaches a client: replays recent output, then streams live data until `detach()`. */
  attach(id: string, listener: TerminalListener): TerminalAttachment | undefined {
    const entry = this.terminals.get(id);
    if (!entry) return undefined;
    if (entry.bufferedBytes > 0) listener.onData(Buffer.concat(entry.chunks));
    if (entry.info.exited) {
      listener.onExit(entry.info.exitCode);
    }
    entry.listeners.add(listener);
    entry.detachedSince = null;
    return {
      write: (data: string) => {
        if (entry.info.exited) return;
        if (!entry.native) {
          entry.child.stdin?.write(data);
          return;
        }
        const bytes = Buffer.from(data, 'utf8');
        for (let i = 0; i < bytes.length; i += MAX_DATA_FRAME) {
          entry.child.stdin?.write(frame('D', bytes.subarray(i, i + MAX_DATA_FRAME)));
        }
      },
      resize: (cols: number, rows: number) => {
        const c = clampDim(cols, 80, 500);
        const r = clampDim(rows, 24, 300);
        if (entry.info.exited) return;
        if (entry.native) {
          const payload = Buffer.alloc(4);
          payload.writeUInt16BE(r, 0);
          payload.writeUInt16BE(c, 2);
          entry.child.stdin?.write(frame('R', payload));
        } else {
          entry.control?.write(`R ${r} ${c}\n`);
        }
      },
      detach: () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) entry.detachedSince = Date.now();
      },
    };
  }

  kill(id: string): boolean {
    const entry = this.terminals.get(id);
    if (!entry) return false;
    this.terminals.delete(id);
    entry.listeners.clear();
    // Closing stdin makes the helper SIGHUP the shell's process group, like closing a window.
    entry.child.stdin?.end();
    const t = setTimeout(() => {
      if (entry.child.exitCode !== null) return;
      if (entry.native && process.platform === 'win32') void killProcessTree(entry.child);
      else entry.child.kill('SIGKILL');
    }, 3000);
    t.unref();
    return true;
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const [id, e] of this.terminals) {
      const idleFor = e.detachedSince === null ? 0 : now - e.detachedSince;
      if (e.info.exited ? idleFor > 60_000 : idleFor > this.idleTimeoutMs) {
        this.kill(id);
      }
    }
  }

  shutdownAll(): void {
    clearInterval(this.reaper);
    for (const id of [...this.terminals.keys()]) this.kill(id);
  }
}
