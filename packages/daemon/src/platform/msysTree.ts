import path from 'node:path';
import { spawn } from 'node:child_process';

/** One process as listed by the `ps` that ships with Git Bash. */
export interface MsysProcess {
  pid: number;
  ppid: number;
  pgid: number;
  winpid: number;
}

const PS_TIMEOUT_MS = 2000;

/** `ps.exe` of the Git for Windows (or MSYS2) install that owns `bashPath`, if `exists` finds it. */
export function findMsysPs(bashPath: string, exists: (p: string) => boolean): string | null {
  const w = path.win32;
  const dir = w.dirname(bashPath);
  // Git\bin\bash.exe is a launcher for Git\usr\bin\bash.exe; ps.exe only exists in the latter directory.
  return [w.join(dir, 'ps.exe'), w.join(dir, '..', 'usr', 'bin', 'ps.exe')].find(exists) ?? null;
}

/** Parses `ps -l`: an optional status letter, then PID PPID PGID WINPID. Defunct entries are already dead. */
export function parseMsysPs(output: string): MsysProcess[] {
  const rows: MsysProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.includes('<defunct>')) continue;
    const m = /^\s*(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), winpid: Number(m[4]) });
  }
  return rows;
}

/** Lists the MSYS processes, or null when `ps` fails or hangs. */
export function listMsysProcesses(psPath: string, spawnFn: typeof spawn = spawn): Promise<MsysProcess[] | null> {
  return new Promise((resolve) => {
    let output = '';
    try {
      const ps = spawnFn(psPath, ['-l'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const timer = setTimeout(() => {
        ps.kill();
        resolve(null);
      }, PS_TIMEOUT_MS);
      timer.unref();
      ps.stdout?.on('data', (d: Buffer) => { output += d.toString('latin1'); });
      ps.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      ps.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? parseMsysPs(output) : null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Follows a process tree through MSYS PIDs. When Git Bash starts a program the intermediate Windows process exits,
 * which breaks the Windows parent chain, but the MSYS parent PID and process group stay correct.
 */
export class MsysTree {
  private readonly pids = new Set<number>();
  private readonly pgids = new Set<number>();

  /** Starts from the processes whose Windows PID is in `winpids`, then adds everything below them. */
  constructor(rows: MsysProcess[], winpids: ReadonlySet<number>) {
    for (const r of rows) if (winpids.has(r.winpid)) this.add(r);
    this.members(rows);
  }

  get empty(): boolean {
    return this.pids.size === 0;
  }

  private add(r: MsysProcess): void {
    this.pids.add(r.pid);
    this.pgids.add(r.pgid);
  }

  /** The rows that belong to the tree; newly found descendants are remembered for the next call. */
  members(rows: MsysProcess[]): MsysProcess[] {
    for (let size = -1; size !== this.pids.size;) {
      size = this.pids.size;
      for (const r of rows) if (this.pids.has(r.pid) || this.pids.has(r.ppid) || this.pgids.has(r.pgid)) this.add(r);
    }
    return rows.filter((r) => this.pids.has(r.pid));
  }
}
