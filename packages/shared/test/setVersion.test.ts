import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const script = path.join(repoRoot, 'scripts/set-version.mjs');

const FILES = [
  'package.json',
  'package-lock.json',
  'packages/shared/package.json',
  'packages/daemon/package.json',
  'packages/mobile/package.json',
  'packages/daemon/src/version.ts',
  'packages/mobile/android/app/build.gradle',
  'desktop/Cargo.toml',
  'desktop/Cargo.lock',
  'tui/Cargo.toml',
  'tui/Cargo.lock',
  'packaging/dist.toml',
];

const tmpDirs: string[] = [];

function fixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-setversion-'));
  tmpDirs.push(dir);
  for (const f of FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, f), path.join(dir, f));
  }
  return dir;
}

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, TILLR_VERSION_ROOT: root },
    encoding: 'utf8',
  });
}

const read = (root: string, f: string) => fs.readFileSync(path.join(root, f), 'utf8');

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('scripts/set-version.mjs', () => {
  it('--check passes on the repository for its own version', () => {
    const v = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
    const r = execFileSync(process.execPath, [script, '--check', `v${v}`], { encoding: 'utf8' });
    expect(r).toContain(v);
  });

  it('bumps every version field on a fixture copy and then passes --check', () => {
    const root = fixture();
    expect(run(root, '1.2.3').status).toBe(0);
    expect(run(root, '--check', 'v1.2.3').status).toBe(0);
    expect(read(root, 'packages/mobile/android/app/build.gradle')).toContain('versionCode 1020399');
    expect(read(root, 'packages/mobile/android/app/build.gradle')).toContain('versionName "1.2.3"');
    expect(read(root, 'desktop/Cargo.lock')).toMatch(/name = "tillr"\nversion = "1.2.3"/);
    expect(read(root, 'tui/Cargo.toml')).toMatch(/\nversion = "1.2.3"/);
    const lock = JSON.parse(read(root, 'package-lock.json'));
    expect(lock.version).toBe('1.2.3');
    expect(lock.packages[''].version).toBe('1.2.3');
    expect(lock.packages['packages/daemon'].dependencies['@tillr/shared']).toBe('1.2.3');
    expect(JSON.parse(read(root, 'packages/daemon/package.json')).dependencies['@tillr/shared']).toBe('1.2.3');
  });

  it('--check fails on a mismatching tag or a drifted file', () => {
    const root = fixture();
    expect(run(root, '1.2.3').status).toBe(0);
    expect(run(root, '--check', 'v1.2.4').status).toBe(1);
    const lockPath = path.join(root, 'package-lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.packages['packages/daemon'].dependencies['@tillr/shared'] = '0.0.1';
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
    const r = run(root, '--check', 'v1.2.3');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('@tillr/shared pin');
  });

  it('rejects invalid versions and minor/patch >= 100', () => {
    const root = fixture();
    expect(run(root, 'abc').status).toBe(2);
    expect(run(root, '1.100.0').status).toBe(2);
    expect(run(root, '1.0.100').status).toBe(2);
    expect(run(root, '1.99.99').status).toBe(0);
    expect(read(root, 'packages/mobile/android/app/build.gradle')).toContain('versionCode 1999999');
  });

  it('supports X.Y.Z-beta.N with a monotonic versionCode', () => {
    const root = fixture();
    const code = (v: string) => {
      expect(run(root, v).status).toBe(0);
      expect(run(root, '--check', `v${v}`).status).toBe(0);
      return Number(/versionCode (\d+)/.exec(read(root, 'packages/mobile/android/app/build.gradle'))![1]);
    };
    const codes = ['0.1.9', '0.2.0-beta.1', '0.2.0-beta.2', '0.2.0'].map(code);
    expect([...codes].sort((a, b) => a - b)).toEqual(codes);
    expect(new Set(codes).size).toBe(codes.length);
    expect(read(root, 'packages/daemon/src/version.ts')).toContain("'0.2.0'");
    code('0.3.0-beta.1');
    expect(read(root, 'packages/daemon/src/version.ts')).toContain("'0.3.0-beta.1'");
    expect(read(root, 'desktop/Cargo.toml')).toMatch(/\nversion = "0.3.0-beta.1"/);
    expect(run(root, '1.0.0-beta.0').status).toBe(2);
    expect(run(root, '1.0.0-rc.1').status).toBe(2);
  });
});
