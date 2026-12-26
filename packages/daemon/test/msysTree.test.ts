import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { findMsysPs, MsysTree, parseMsysPs } from '../src/platform/msysTree.js';
import { killProcessTree } from '../src/platform/shell.js';

const HEADER = '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND\n';
// The tree from #296: sleep's Windows parent is gone, but its MSYS parent is still bash (100).
const BASH = '      100       1     100        736  ?         197609 10:00:00 /usr/bin/bash\n';
const SLEEP = 'S     101     100     100       1368  ?         197609 10:00:00 /usr/bin/sleep\n';
const OTHER = '      200       1     200       5000  pty0      197609 09:00:00 /usr/bin/bash\n';
// Localized output (Italian); 3312 is the Git\bin\bash.exe launcher, 736 the real shell.
const taskkillOutput = () =>
  `OPERAZIONE RIUSCITA: il processo con PID 736 (processo figlio del PID 3312) è stato terminato.\r\n`
  + `OPERAZIONE RIUSCITA: il processo con PID 3312 (processo figlio del PID ${process.pid}) è stato terminato.\r\n`;

/** Replies to each spawn with the next queued output (null = exit code 1) and records the calls. */
function scriptedSpawn(outputs: (string | null)[]) {
  const calls: string[][] = [];
  const fn = ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    const output = outputs.shift() ?? null;
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true });
    setImmediate(() => {
      if (output !== null) child.stdout.emit('data', Buffer.from(output));
      child.emit('close', output === null ? 1 : 0);
    });
    return child;
  }) as unknown as typeof spawn;
  return { calls, fn };
}

const kill = (fn: typeof spawn) => killProcessTree({ pid: 3312, kill: () => true }, 'win32', fn, 'ps.exe');
const ROOT_KILL = ['taskkill', '/PID', '3312', '/T', '/F'];

describe('Git Bash process tree', () => {
  it('parses ps -l, with and without a status letter, and skips defunct processes', () => {
    expect(parseMsysPs(HEADER + BASH + SLEEP + SLEEP.replace('/usr/bin/sleep', '<defunct>'))).toEqual([
      { pid: 100, ppid: 1, pgid: 100, winpid: 736 },
      { pid: 101, ppid: 100, pgid: 100, winpid: 1368 },
    ]);
  });

  it('finds ps.exe from both the launcher and the real bash', () => {
    const ps = 'C:\\Git\\usr\\bin\\ps.exe';
    expect(findMsysPs('C:\\Git\\bin\\bash.exe', (p) => p === ps)).toBe(ps);
    expect(findMsysPs('C:\\Git\\usr\\bin\\bash.exe', (p) => p === ps)).toBe(ps);
    expect(findMsysPs('C:\\Git\\bin\\bash.exe', () => false)).toBeNull();
  });

  it('follows descendants into other process groups', () => {
    const rows = [
      { pid: 103, ppid: 102, pgid: 102, winpid: 3 },
      { pid: 102, ppid: 100, pgid: 102, winpid: 2 },
      { pid: 100, ppid: 1, pgid: 100, winpid: 1 },
      { pid: 200, ppid: 1, pgid: 200, winpid: 9 },
    ];
    expect(new MsysTree(rows, new Set([1])).members(rows).map((r) => r.winpid)).toEqual([3, 2, 1]);
  });

  it('kills the orphans taskkill cannot reach and leaves other shells alone', async () => {
    const { calls, fn } = scriptedSpawn([
      HEADER + OTHER + BASH + SLEEP, taskkillOutput(), HEADER + OTHER + SLEEP, '', HEADER + OTHER,
    ]);
    await kill(fn);
    expect(calls).toEqual([
      ['ps.exe', '-l'], ROOT_KILL, ['ps.exe', '-l'], ['taskkill', '/PID', '1368', '/T', '/F'], ['ps.exe', '-l'],
    ]);
  });

  it('never treats the daemon as part of the tree when it was itself started from Git Bash', async () => {
    const daemon = `      300     200     200 ${process.pid}  pty0      197609 09:00:00 /c/node/node\n`;
    const { calls, fn } = scriptedSpawn([HEADER + OTHER + daemon + BASH, taskkillOutput(), HEADER + OTHER + daemon]);
    await kill(fn);
    expect(calls).toEqual([['ps.exe', '-l'], ROOT_KILL, ['ps.exe', '-l']]);
  });

  it('does not kill the daemon even if it shares a process group with the shell', async () => {
    const daemon = `      300     200     100 ${process.pid}  pty0      197609 09:00:00 /c/node/node\n`;
    const { calls, fn } = scriptedSpawn([HEADER + daemon + BASH, taskkillOutput(), HEADER + daemon]);
    await kill(fn);
    expect(calls).toEqual([['ps.exe', '-l'], ROOT_KILL, ['ps.exe', '-l']]);
  });

  it('finds orphans when the shell exits between the listing and taskkill', async () => {
    const { calls, fn } = scriptedSpawn([HEADER + BASH + SLEEP, '', HEADER + SLEEP, '', HEADER]);
    await killProcessTree({ pid: 736, kill: () => true }, 'win32', fn, 'ps.exe');
    expect(calls[3]).toEqual(['taskkill', '/PID', '1368', '/T', '/F']);
  });

  it('gives up after a fixed number of passes if a survivor cannot be killed', async () => {
    const stuck = HEADER + SLEEP;
    const { calls, fn } = scriptedSpawn([HEADER + BASH + SLEEP, taskkillOutput(), stuck, '', stuck, '', stuck, '', stuck]);
    await kill(fn);
    expect(calls).toHaveLength(8);
  });

  it('still runs taskkill when ps fails, and uses the first listing when only the second fails', async () => {
    const failed = scriptedSpawn([null, taskkillOutput()]);
    await kill(failed.fn);
    expect(failed.calls).toEqual([['ps.exe', '-l'], ROOT_KILL]);

    const second = scriptedSpawn([HEADER + BASH + SLEEP, taskkillOutput(), null, '']);
    await kill(second.fn);
    expect(second.calls.at(-1)).toEqual(['taskkill', '/PID', '1368', '/T', '/F']);
  });
});
