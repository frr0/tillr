import { describe, it, expect } from 'vitest';
import { escapeCmdArgument, resolveSpawnTarget, resolveWin32Executable } from '../src/platform/spawnCommand.js';
import { resolveShell } from '../src/platform/shell.js';

const files = (list: string[]) => (p: string) => list.includes(p);
const env = { PATH: 'C:\\Tools;"C:\\Users\\me\\AppData\\Roaming\\npm"', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };

describe('resolveSpawnTarget', () => {
  it('is the identity off win32', () => {
    expect(resolveSpawnTarget('claude', ['-p', 'a&b'], { platform: 'linux' })).toEqual({ command: 'claude', args: ['-p', 'a&b'] });
  });

  it('spawns .exe directly', () => {
    const t = resolveSpawnTarget('claude', ['x'], { platform: 'win32', env, isFile: files(['C:\\Tools\\claude.exe']) });
    expect(t).toEqual({ command: 'C:\\Tools\\claude.exe', args: ['x'], windowsHide: true });
  });

  it('wraps npm .cmd shims in cmd.exe with verbatim arguments', () => {
    const t = resolveSpawnTarget('opencode', ['run', '--', 'hi there'], {
      platform: 'win32', env, isFile: files(['C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd']),
    });
    expect(t.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(t.windowsVerbatimArguments).toBe(true);
    expect(t.windowsHide).toBe(true);
    expect(t.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    // The command and every argument are caret-escaped twice; spaces inside arguments are escaped too.
    expect(t.args[3]).toBe('"C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd ^^^"run^^^" ^^^"--^^^" ^^^"hi^^^ there^^^""');
  });

  it('returns the input untouched when nothing resolves', () => {
    expect(resolveSpawnTarget('nope', ['a'], { platform: 'win32', env, isFile: () => false })).toEqual({ command: 'nope', args: ['a'], windowsHide: true });
  });

  it('honours PATHEXT order and explicit paths', () => {
    expect(resolveWin32Executable('x', { env, isFile: files(['C:\\Tools\\x.cmd', 'C:\\Tools\\x.exe']) })).toBe('C:\\Tools\\x.exe');
    expect(resolveWin32Executable('C:\\bin\\y', { env, isFile: files(['C:\\bin\\y.cmd']) })).toBe('C:\\bin\\y.cmd');
    expect(resolveWin32Executable('z.exe', { env, isFile: files(['C:\\Tools\\z.exe']) })).toBe('C:\\Tools\\z.exe');
  });
});

describe('escapeCmdArgument', () => {
  it('quotes and caret-escapes every cmd metacharacter', () => {
    expect(escapeCmdArgument('a&b|c', false)).toBe('^"a^&b^|c^"');
    expect(escapeCmdArgument('%PATH% !x! a^b', false)).toBe('^"^%PATH^%^ ^!x^!^ a^^b^"');
    expect(escapeCmdArgument('(a)<b>', false)).toBe('^"^(a^)^<b^>^"');
  });

  it('escapes embedded quotes and trailing backslashes for the CRT', () => {
    expect(escapeCmdArgument('say "hi"', false)).toBe('^"say^ \\^"hi\\^"^"');
    expect(escapeCmdArgument('dir\\', false)).toBe('^"dir\\\\^"');
    expect(escapeCmdArgument('a\\"b', false)).toBe('^"a\\\\\\^"b^"');
  });

  it('double escapes for batch shims', () => {
    expect(escapeCmdArgument('a&b', true)).toBe('^^^"a^^^&b^^^"');
    expect(escapeCmdArgument('%X%', true)).toBe('^^^"^^^%X^^^%^^^"');
  });

  it('rejects line breaks, which cmd.exe would truncate at', () => {
    expect(() => escapeCmdArgument('a\nb', true)).toThrow(/line breaks/);
    expect(() => escapeCmdArgument('a\rb', true)).toThrow(/line breaks/);
  });
});

describe('resolveShell', () => {
  it('uses bash -lc on POSIX', () => {
    expect(resolveShell({ platform: 'linux' })).toEqual({ command: 'bash', args: ['-lc'], label: 'bash' });
  });

  it('prefers Git Bash under Program Files', () => {
    const git = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const s = resolveShell({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, exists: files([git]) });
    expect(s).toEqual({ command: git, args: ['-lc'], label: 'Git Bash' });
  });

  it('finds bash.exe on PATH but skips the WSL launcher', () => {
    const wsl = 'C:\\Windows\\System32\\bash.exe';
    const mine = 'D:\\git\\bash.exe';
    const penv = { PATH: 'C:\\Windows\\System32;D:\\git' };
    expect(resolveShell({ platform: 'win32', env: penv, exists: files([wsl, mine]) }).command).toBe(mine);
    expect(resolveShell({ platform: 'win32', env: penv, exists: files([wsl]) }).label).toBe('PowerShell');
  });

  it('falls back to PowerShell', () => {
    expect(resolveShell({ platform: 'win32', env: {}, exists: () => false })).toEqual({
      command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command'], label: 'PowerShell',
    });
  });
});
