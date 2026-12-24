import { afterAll, describe, expect, it } from 'vitest';
import os from 'node:os';
import { TerminalManager } from '../src/terminals.js';

const waitFor = async (pred: () => boolean, timeoutMs = 8000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('TerminalManager (python PTY helper)', () => {
  // Plain sh, not a login shell: the user's rc files may exec tmux or print banners.
  const mgr = new TerminalManager({ shell: '/bin/sh', login: false });
  afterAll(() => mgr.shutdownAll());

  // POSIX-only by nature: python PTY helper (ConPTY comes later in #178)
  it.skipIf(process.platform === 'win32')('runs commands in a real tty, resizes, replays output and reports exit', async () => {
    const info = mgr.create(os.tmpdir(), 100, 30);
    let out = '';
    let exitCode: number | null | undefined;
    const a = mgr.attach(info.id, {
      onData: (c) => {
        out += c.toString('utf8');
      },
      onExit: (c) => {
        exitCode = c;
      },
    })!;

    a.write('tty -s && echo is-tty-$((40+2)); stty size\r');
    await waitFor(() => out.includes('is-tty-42') && out.includes('30 100'));

    a.resize(120, 40);
    a.write('stty size\r');
    await waitFor(() => out.includes('40 120'));

    // A second client attaching later gets the earlier output replayed.
    a.detach();
    let replay = '';
    const b = mgr.attach(info.id, {
      onData: (c) => {
        replay += c.toString('utf8');
      },
      onExit: (c) => {
        exitCode = c;
      },
    })!;
    expect(replay).toContain('is-tty-42');

    b.write('exit 3\r');
    await waitFor(() => exitCode !== undefined);
    expect(exitCode).toBe(3);
    expect(mgr.get(info.id)?.exited).toBe(true);
    expect(mgr.kill(info.id)).toBe(true);
    expect(mgr.get(info.id)).toBeUndefined();
  });

  it('kill hangs up a running shell', async () => {
    const info = mgr.create(os.tmpdir(), 80, 24);
    expect(mgr.get(info.id)?.exited).toBe(false);
    expect(mgr.kill(info.id)).toBe(true);
    expect(mgr.attach(info.id, { onData: () => {}, onExit: () => {} })).toBeUndefined();
  });
});
