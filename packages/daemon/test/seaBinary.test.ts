import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binary = path.join(root, 'dist-bin', process.platform === 'win32' ? 'tillr-daemon.exe' : 'tillr-daemon');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

// Runs only after `npm run build:daemon-bin`; skipped otherwise.
describe.skipIf(!fs.existsSync(binary))('SEA binary smoke', () => {
  it('prints the bundled version', () => {
    const out = execFileSync(binary, ['version'], { encoding: 'utf8' });
    expect(out.trim()).toBe(`tillr-daemon ${process.env.TILLR_VERSION || pkg.version}`);
  });

  it('prints usage with --help', () => {
    const out = execFileSync(binary, ['--help'], { encoding: 'utf8' });
    expect(out).toContain('Usage: tillr-daemon');
    expect(out).toContain('serve');
  });
});
