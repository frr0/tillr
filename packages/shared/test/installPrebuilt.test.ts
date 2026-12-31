import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const COMMANDS = 'packages/shared/src/commands.json';

// Serves canned API responses through the script's own jq filters.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1 $2" = "run download" ]; then
  while [ "$1" != "--dir" ]; do shift; done
  cp "$FAKE_DATA"/download/* "$2"/
  exit
fi
filter=
url=
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter=$2; shift ;;
    repos/*) url=$1 ;;
  esac
  shift
done
case "$url" in
  */actions/artifacts\\?name=*) file=artifacts ;;
  */actions/runs/*) file=run ;;
  */actions/workflows/*) file=runs ;;
  *) exit 1 ;;
esac
jq -r "$filter" "$FAKE_DATA/$file.json"
`;

// Logs every call; `devices`, `get-state` and `install` answer as configured by the test.
const FAKE_ADB = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DATA/adb.log"
case "$1" in
  devices) printf 'List of devices attached\\n%b' "\${FAKE_DEVICES-emulator-5554\\tdevice\\n}" ;;
  get-state) echo "\${FAKE_STATE:-device}" ;;
  install) echo "\${FAKE_INSTALL:-Success}"; [ -z "\${FAKE_INSTALL:-}" ] ;;
  *) exit 1 ;;
esac
`;

const tmpDirs: string[] = [];

function fixture({
  target = 'tui',
  headRepo = 1,
  badChecksum = false,
  artifact = true,
  runPath = 'main-binaries',
} = {}) {
  const file = target === 'apk' ? 'tillr-debug.apk' : 'lazytillr';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-prebuilt-'));
  tmpDirs.push(dir);
  const repo = path.join(dir, 'repo');
  const data = path.join(dir, 'data');
  const bin = path.join(dir, 'bin');
  const cache = path.join(dir, 'cache');
  const apkDir = path.join(cache, 'tillr');
  const apkPath = path.join(apkDir, 'tillr-debug.apk');
  const write = (file: string, content: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content, { mode });
  };

  for (const f of ['scripts/install-prebuilt.sh', 'scripts/prebuilt-key.sh']) {
    write(`repo/${f}`, fs.readFileSync(path.join(repoRoot, f), 'utf8'), 0o755);
  }
  write('repo/tui/main.rs', 'fn main() {}\n');
  write(`repo/${COMMANDS}`, '[]\n');
  for (const f of ['packages/mobile/main.ts', 'package.json', 'package-lock.json', 'tsconfig.base.json']) {
    write(`repo/${f}`, '{}\n');
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
    });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init', '--no-verify');

  const run = { id: 7, head_branch: 'main', repository_id: 1, head_repository_id: headRepo };
  write('data/artifacts.json', JSON.stringify({ artifacts: artifact ? [{ expired: false, workflow_run: run }] : [] }));
  write('data/run.json', JSON.stringify({ path: `.github/workflows/${runPath}.yml`, event: 'push' }));
  write('data/runs.json', JSON.stringify({ workflow_runs: [{ status: 'completed' }] }));
  const content = '#!/bin/sh\necho new\n';
  const sum = createHash('sha256')
    .update(badChecksum ? 'other' : content)
    .digest('hex');
  write(`data/download/${file}`, content);
  write(`data/download/${file}.sha256`, `${sum}  ${file}\n`);
  write('path/gh', FAKE_GH, 0o755);
  write('path/adb', FAKE_ADB, 0o755);
  write('bin/lazytillr', 'old\n');

  const install = (env: Record<string, string> = {}, cwd?: string) =>
    spawnSync(path.join(repo, 'scripts/install-prebuilt.sh'), [target], {
      cwd,
      env: {
        ...process.env,
        ANDROID_SERIAL: '',
        PATH: `${path.join(dir, 'path')}:${process.env.PATH}`,
        FAKE_DATA: data,
        TILLR_BIN_DIR: bin,
        TILLR_APK_DIR: '',
        XDG_CACHE_HOME: cache,
        TILLR_POLL_SECONDS: '0',
        TILLR_GRACE_SECONDS: '0',
        TILLR_WAIT_SECONDS: '0',
        ...env,
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
  const noAdbPath = () => {
    const noAdbDir = path.join(dir, 'no-adb');
    fs.mkdirSync(noAdbDir, { recursive: true });
    fs.copyFileSync(path.join(dir, 'path', 'gh'), path.join(noAdbDir, 'gh'));
    fs.chmodSync(path.join(noAdbDir, 'gh'), 0o755);
    const filtered: string[] = [noAdbDir];
    for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!entry) continue;
      if (fs.existsSync(path.join(entry, 'adb'))) {
        const shadow = path.join(dir, `shadow-${filtered.length}`);
        fs.mkdirSync(shadow, { recursive: true });
        for (const name of fs.readdirSync(entry)) {
          if (name !== 'adb') fs.symlinkSync(path.join(entry, name), path.join(shadow, name));
        }
        filtered.push(shadow);
      } else {
        filtered.push(entry);
      }
    }
    return filtered.join(path.delimiter);
  };
  const installed = () => fs.readFileSync(path.join(bin, 'lazytillr'), 'utf8');
  const adbLog = () => {
    const log = path.join(data, 'adb.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  };
  return { dir, repo, bin, cache, apkDir, apkPath, content, install, noAdbPath, installed, write, adbLog };
}

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('install-prebuilt.sh', () => {
  it('installs the verified binary and leaves no temporary file', () => {
    const f = fixture();
    const res = f.install();
    expect(res.status, res.stderr).toBe(0);
    expect(f.installed()).toBe(f.content);
    expect(fs.statSync(path.join(f.bin, 'lazytillr')).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(f.bin)).toEqual(['lazytillr']);
  });

  it.each([
    ['a bad checksum', { badChecksum: true }, 'checksum mismatch'],
    ['a fork artifact', { headRepo: 2 }, 'no run in progress'],
    ['another workflow', { runPath: 'evil' }, 'no run in progress'],
    ['a missing artifact with no active run', { artifact: false }, 'npm run install:tui'],
  ])('rejects %s', (_name, options, message) => {
    const f = fixture(options);
    const res = f.install();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
    expect(f.installed()).toBe('old\n');
  });

  it('keeps waiting while a run may not be registered yet', () => {
    const res = fixture({ artifact: false }).install({ TILLR_GRACE_SECONDS: '60' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('timed out');
  });

  it.each(['tui/main.rs', COMMANDS, 'tui/untracked.rs'])('refuses uncommitted changes in %s', (file) => {
    const f = fixture();
    f.write(`repo/${file}`, 'changed\n');
    const res = f.install();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('uncommitted changes');
    expect(f.installed()).toBe('old\n');
  });

  it('saves and installs the verified APK on the only connected device', () => {
    const f = fixture({ target: 'apk' });
    const res = f.install();
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(f.apkPath);
    expect(res.stdout).toContain('on emulator-5554');
    expect(fs.readFileSync(f.apkPath, 'utf8')).toBe(f.content);
    expect(fs.statSync(f.apkPath).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(f.apkDir)).toEqual(['tillr-debug.apk']);
    expect(f.adbLog()).toEqual(['devices', `install -r ${f.apkPath}`]);
    expect(f.installed()).toBe('old\n');
  });

  it.each([
    ['no device', ''],
    ['an unauthorized device', 'abc\\tunauthorized\\n'],
  ])('saves the verified APK and skips adb install with %s', (_name, devices) => {
    const f = fixture({ target: 'apk' });
    const res = f.install({ FAKE_DEVICES: devices });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(f.apkPath);
    expect(res.stdout).toContain('skipped phone install');
    expect(fs.readFileSync(f.apkPath, 'utf8')).toBe(f.content);
    expect(fs.statSync(f.apkPath).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(f.apkDir)).toEqual(['tillr-debug.apk']);
    expect(f.adbLog()).toEqual(['devices']);
  });

  it('saves the verified APK when adb is not installed and ANDROID_SERIAL is unset', () => {
    const f = fixture({ target: 'apk' });
    const res = f.install({ PATH: f.noAdbPath() });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('skipped phone install');
    expect(fs.readFileSync(f.apkPath, 'utf8')).toBe(f.content);
    expect(f.adbLog()).toEqual([]);
  });

  it('ignores relative XDG_CACHE_HOME and falls back to $HOME/.cache', () => {
    const f = fixture({ target: 'apk' });
    const fakeHome = path.join(f.dir, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const res = f.install({ HOME: fakeHome, XDG_CACHE_HOME: 'rel/cache' }, f.dir);
    expect(res.status, res.stderr).toBe(0);
    const homeApk = path.join(fakeHome, '.cache', 'tillr', 'tillr-debug.apk');
    expect(fs.readFileSync(homeApk, 'utf8')).toBe(f.content);
    expect(fs.existsSync(path.join(f.dir, 'rel'))).toBe(false);
    expect(fs.existsSync(path.join(f.repo, 'rel'))).toBe(false);
  });

  it('resolves relative TILLR_APK_DIR against the caller cwd', () => {
    const f = fixture({ target: 'apk' });
    const caller = path.join(f.dir, 'caller');
    fs.mkdirSync(caller, { recursive: true });
    const res = f.install({ TILLR_APK_DIR: 'out/apks' }, caller);
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(caller, 'out', 'apks', 'tillr-debug.apk'), 'utf8')).toBe(f.content);
    expect(fs.existsSync(path.join(f.repo, 'out'))).toBe(false);
  });

  it('installs to explicit ready ANDROID_SERIAL even when two devices are attached', () => {
    const f = fixture({ target: 'apk' });
    const res = f.install({ ANDROID_SERIAL: 'b', FAKE_DEVICES: 'a\\tdevice\\nb\\tdevice\\n', FAKE_STATE: 'device' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('on b');
    expect(fs.readFileSync(f.apkPath, 'utf8')).toBe(f.content);
    expect(f.adbLog()).toEqual(['get-state', `install -r ${f.apkPath}`]);
  });

  it('fails before querying CI when explicit ANDROID_SERIAL is set without adb', () => {
    const f = fixture({ target: 'apk', artifact: false });
    const res = f.install({ ANDROID_SERIAL: 'b', PATH: f.noAdbPath() });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('adb is required');
    expect(f.adbLog()).toEqual([]);
  });

  it('stops before querying CI when explicit ANDROID_SERIAL is not ready', () => {
    const f = fixture({ target: 'apk', artifact: false });
    const res = f.install({ ANDROID_SERIAL: 'emu-missing', FAKE_STATE: 'offline' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('not ready');
    expect(f.adbLog()).toEqual(['get-state']);
  });

  it('stops before querying CI with two devices and no ANDROID_SERIAL', () => {
    const f = fixture({ target: 'apk', artifact: false });
    const res = f.install({ FAKE_DEVICES: 'a\\tdevice\\nb\\tdevice\\n' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('expected one device');
    expect(f.adbLog()).toEqual(['devices']);
  });

  it('does not save or install an APK with a bad checksum', () => {
    const f = fixture({ target: 'apk', badChecksum: true });
    f.write('cache/tillr/tillr-debug.apk', 'old-apk\n');
    const res = f.install();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('checksum mismatch');
    expect(fs.readFileSync(f.apkPath, 'utf8')).toBe('old-apk\n');
    expect(f.adbLog()).toEqual(['devices']);
  });

  it.each([
    ['Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', 'The phone app was not changed.'],
    ['Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]', 'adb install failed'],
  ])('reports %s without uninstalling', (output, message) => {
    const f = fixture({ target: 'apk' });
    const res = f.install({ FAKE_INSTALL: output });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
    expect(f.adbLog()).toEqual(['devices', expect.stringMatching(/^install -r /)]);
  });

  it('names the local APK build when CI has no artifact', () => {
    const res = fixture({ target: 'apk', artifact: false }).install();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("'npm run build:apk'");
  });

  it('lists only inputs that the workflow path filter covers', () => {
    const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/main-binaries.yml'), 'utf8');
    for (const target of ['desktop', 'tui', 'apk']) {
      const inputs = execFileSync(path.join(repoRoot, 'scripts/prebuilt-key.sh'), [target, '--inputs'], {
        encoding: 'utf8',
      });
      for (const input of inputs.trim().split('\n')) {
        const isDir = fs.statSync(path.join(repoRoot, input)).isDirectory();
        expect(workflow).toContain(`- ${input}${isDir ? '/**' : ''}\n`);
      }
    }
  });
});
