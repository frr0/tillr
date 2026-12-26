import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveShell } from '../src/platform/shell.js';
import { TerminalManager, type TerminalAttachment, type TerminalListener } from '../src/terminals.js';

const waitFor = async (pred: () => boolean, timeoutMs = 8000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

function findNativeHelper(): string | undefined {
  const exe = process.platform === 'win32' ? 'tillr-pty.exe' : 'tillr-pty';
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const candidates = [
    process.env.TILLR_PTY_HELPER,
    ...['debug', 'release'].map((p) => path.join(root, 'desktop', 'target', p, exe)),
  ];
  return candidates.find((p): p is string => Boolean(p) && fs.existsSync(p!));
}

const nativeHelper = findNativeHelper();

describe.skipIf(process.platform === 'win32')('TerminalManager (python PTY helper)', () => {
  // Plain sh, not a login shell: the user's rc files may exec tmux or print banners.
  const mgr = new TerminalManager({ backend: 'python', shell: '/bin/sh', login: false });
  afterAll(() => mgr.shutdownAll());

  // POSIX-only by nature: python PTY helper (Windows uses the native backend below)
  it('runs commands in a real tty, resizes, replays output and reports exit', async () => {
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

describe.skipIf(!nativeHelper)('TerminalManager (native tillr-pty helper)', () => {
  const win = process.platform === 'win32';
  const isBash = !win || /bash/i.test(resolveShell().command);
  const mgr = new TerminalManager({
    backend: 'native',
    helperPath: nativeHelper,
    shell: win ? undefined : '/bin/sh',
    login: false,
  });
  afterAll(() => mgr.shutdownAll());

  /**
   * Attaches like a real terminal: ConPTY holds back all output until its initial cursor position
   * query (`ESC[6n`) is answered, which xterm.js does for the app.
   */
  const attachTerminal = (id: string, listener: TerminalListener) => {
    let pending = 0;
    let attachment: TerminalAttachment | undefined;
    const answer = () => {
      for (; attachment && pending > 0; pending--) attachment.write('\x1b[1;1R');
    };
    attachment = mgr.attach(id, {
      ...listener,
      onData: (c) => {
        listener.onData(c);
        pending += c.toString('latin1').split('\x1b[6n').length - 1;
        answer();
      },
    })!;
    answer();
    return attachment;
  };

  it('echoes input, survives resize and reports exit', async () => {
    const info = mgr.create(os.tmpdir(), 100, 30);
    let out = '';
    let exitCode: number | null | undefined;
    const a = attachTerminal(info.id, {
      onData: (c) => {
        out += c.toString('utf8');
      },
      onExit: (c) => {
        exitCode = c;
      },
    });
    a.write(win && !isBash ? 'echo ("marker-" + 42)\r' : 'echo marker-$((40+2))\r');
    await waitFor(() => out.includes('marker-42'));
    a.resize(120, 40);
    a.write('echo after-resize\r');
    await waitFor(() => out.includes('after-resize'));
    a.write('exit 3\r');
    await waitFor(() => exitCode !== undefined, 15000);
    expect(exitCode).toBe(3);
    expect(mgr.kill(info.id)).toBe(true);
  }, 40_000);

  it('survives a write larger than one frame', async () => {
    const info = mgr.create(os.tmpdir(), 80, 24);
    let out = '';
    let exited = false;
    const a = attachTerminal(info.id, { onData: (c) => (out += c.toString('utf8')), onExit: () => (exited = true) });
    const echo = (l: string, r: string) => (win && !isBash ? `echo ("${l}" + "${r}")` : `echo ${l}""${r}`);
    a.write(`${echo('rea', 'dy')}\r`);
    await waitFor(() => out.includes('ready'), 15000);
    a.write(' '.repeat(1.5 * 1024 * 1024));
    if (win) {
      // ConPTY turns input into key events, far too slow to wait for the shell to consume it all. The helper
      // exits as soon as it reads the header of an oversized frame, so staying alive is what matters.
      await new Promise((r) => setTimeout(r, 3000));
      expect(exited).toBe(false);
    } else {
      a.write(`${echo('big-', 'ok')}\r`);
      await waitFor(() => out.includes('big-ok'), 15000);
    }
    mgr.kill(info.id);
  }, 40_000);

  it('kill ends a running shell', async () => {
    const info = mgr.create(os.tmpdir(), 80, 24);
    expect(mgr.kill(info.id)).toBe(true);
  });

  it('reports a clear error when the helper is missing', () => {
    const bad = new TerminalManager({ backend: 'native', helperPath: path.join(os.tmpdir(), 'nope-tillr-pty') });
    expect(() => bad.create(os.tmpdir(), 80, 24)).toThrow(/helper/);
    bad.shutdownAll();
  });
});
