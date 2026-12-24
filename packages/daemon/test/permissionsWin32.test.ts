import { afterEach, describe, expect, it } from 'vitest';
import { expandPathPattern, pathGlobMatches, toGlobPath } from '../src/permissions/engine.js';
import { resolvePath } from '../src/permissions/normalize.js';

const realPlatform = process.platform;
function setPlatform(p: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: p });
}
afterEach(() => setPlatform(realPlatform));


// Exercises Windows-style paths on every platform via the explicit win32 flag.
const win = (value: string, pattern: string) => pathGlobMatches(value, pattern, true, true);

describe('permission path matching with Windows paths', () => {
  it('canonicalizes separators and case only for win32', () => {
    expect(toGlobPath('C:\\Users\\X\\.ssh\\id_rsa', true)).toBe('c:/users/x/.ssh/id_rsa');
    expect(toGlobPath('C:\\a\\B', false)).toBe('C:\\a\\B');
  });

  it('matches secret deny rules against backslash and mixed-separator paths', () => {
    expect(win('C:\\Users\\x\\.ssh\\id_rsa', 'C:\\Users\\x\\.ssh\\**')).toBe(true);
    expect(win('C:\\Users\\x\\.ssh\\id_rsa', '**/id_*')).toBe(true);
    expect(win('C:/Users/x/.aws/credentials', 'c:\\users\\x\\.aws\\**')).toBe(true);
    expect(win('C:\\Users\\x\\.config\\keys\\id_rsa', '**/id_*')).toBe(true);
    expect(win('D:\\proj\\.env.production', '**/.env*')).toBe(true);
    expect(win('D:\\proj\\certs\\key.PEM', '**/*.pem')).toBe(true);
  });

  it('is case-insensitive on the drive letter and path', () => {
    expect(win('c:\\USERS\\x\\.SSH\\id_rsa', 'C:/Users/x/.ssh/**')).toBe(true);
  });

  it('does not match unrelated paths', () => {
    expect(win('C:\\Users\\x\\docs\\notes.txt', 'C:\\Users\\x\\.ssh\\**')).toBe(false);
    expect(win('C:\\Users\\y\\.ssh\\id_rsa', 'C:\\Users\\x\\.ssh\\**')).toBe(false);
  });

  it('keeps POSIX matching unchanged', () => {
    expect(pathGlobMatches('/home/u/.ssh/id_rsa', '/home/u/.ssh/**', true, false)).toBe(true);
    expect(pathGlobMatches('/home/u/.SSH/id_rsa', '/home/u/.ssh/**', true, false)).toBe(false);
  });
});

describe('Windows separators in rule expansion and allow rules', () => {
  const ctx = { workspace: '/ws', home: '/home/u' };

  it('expands ~\\ and ${workspace}\\ on win32 only', () => {
    setPlatform('win32');
    expect(expandPathPattern('~\\x', ctx)).toMatch(/home.u.x$/);
    expect(expandPathPattern('${workspace}\\x', ctx)).toMatch(/ws.x$/);
    expect(resolvePath('~\\x', '/cwd', '/home/u')).toMatch(/home.u.x$/);
    setPlatform('linux');
    expect(expandPathPattern('~\\x', ctx)).toBe('~\\x');
    expect(expandPathPattern('${workspace}\\x', ctx)).toBe('${workspace}\\x');
    expect(resolvePath('~\\x', '/cwd', '/home/u')).toMatch(/cwd.~.x$/);
  });

  it('allow rules (matchDotSegments=false) never widen into dot directories', () => {
    expect(pathGlobMatches('C:\\ws\\src\\a.ts', 'C:\\ws\\**', false, true)).toBe(true);
    expect(pathGlobMatches('C:\\ws\\.ssh\\id_rsa', 'C:\\ws\\**', false, true)).toBe(false);
    expect(pathGlobMatches('C:\\ws\\.ssh\\id_rsa', 'C:\\ws\\**', true, true)).toBe(true);
  });
});
