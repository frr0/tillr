import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');

// Serves scripted GitHub CLI behavior driven by files in $FAKE_DATA.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_DATA/gh.log"

case "$1 \${2:-}" in
  "auth status")
    exit "\${FAKE_GH_AUTH_EXIT:-0}"
    ;;
  "workflow run")
    target=
    request_id=
    for arg in "$@"; do
      case "$arg" in
        target=*) target=\${arg#target=} ;;
        request_id=*) request_id=\${arg#request_id=} ;;
      esac
    done
    echo "$request_id" > "$FAKE_DATA/.tmp.$$"
    mv "$FAKE_DATA/.tmp.$$" "$FAKE_DATA/request_id.$target"
    echo "$request_id" > "$FAKE_DATA/request_id"
    # Hold each dispatch until FAKE_BARRIER invocations have dispatched.
    if [ -n "\${FAKE_BARRIER:-}" ]; then
      for _ in $(seq 200); do
        [ "$(ls "$FAKE_DATA"/request_id.* | wc -l)" -ge "$FAKE_BARRIER" ] && break
        sleep 0.05
      done
    fi
    exit "\${FAKE_GH_DISPATCH_EXIT:-0}"
    ;;
  "run view")
    echo "fake failure log"
    exit 0
    ;;
  "run cancel")
    exit 0
    ;;
  "api ")
    ;;
esac

if [ "$1" != "api" ]; then
  exit 1
fi

url=
filter=
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter=$2; shift ;;
    repos/*) url=$1 ;;
  esac
  shift
done

case "$url" in
  */actions/workflows/ci.yml/runs*)
    if [ -f "$FAKE_DATA/ci.err" ]; then
      exit 1
    fi
    if [ -f "$FAKE_DATA/ci.json" ]; then
      jq -r "$filter" "$FAKE_DATA/ci.json"
    else
      jq -r "$filter" <<<'{"workflow_runs":[]}'
    fi
    ;;
  */actions/workflows/remote-check.yml/runs*)
    counter_file="$FAKE_DATA/list.count"
    count=0
    [ -f "$counter_file" ] && count=$(cat "$counter_file")
    count=$((count + 1))
    echo "$count" > "$counter_file"
    if [ -f "$FAKE_DATA/list.$count.err" ]; then
      exit 1
    fi
    if [ -f "$FAKE_DATA/list.$count.json" ]; then
      file="$FAKE_DATA/list.$count.json"
    elif [ -f "$FAKE_DATA/list.json" ]; then
      file="$FAKE_DATA/list.json"
    else
      exit 1
    fi
    json=$(cat "$file")
    # __REQUEST_ID__ is the last dispatched id, __REQUEST_ID_<target>__ the id per target.
    if [ -f "$FAKE_DATA/request_id" ]; then
      json=\${json//__REQUEST_ID__/$(cat "$FAKE_DATA/request_id")}
      for saved in "$FAKE_DATA"/request_id.*; do
        [ -f "$saved" ] || continue
        json=\${json//__REQUEST_ID_\${saved##*.}__/$(cat "$saved")}
      done
    fi
    jq -r "$filter" <<<"$json"
    ;;
  */actions/runs/*)
    run_id=\${url##*/}
    if [ -f "$FAKE_DATA/run-$run_id.json" ]; then
      jq -r "$filter" "$FAKE_DATA/run-$run_id.json"
      exit 0
    fi
    counter_file="$FAKE_DATA/run.count"
    count=0
    [ -f "$counter_file" ] && count=$(cat "$counter_file")
    count=$((count + 1))
    echo "$count" > "$counter_file"
    if [ -f "$FAKE_DATA/run.$count.err" ]; then
      exit 1
    fi
    if [ -f "$FAKE_DATA/run.$count.json" ]; then
      file="$FAKE_DATA/run.$count.json"
    elif [ -f "$FAKE_DATA/run.json" ]; then
      file="$FAKE_DATA/run.json"
    else
      exit 1
    fi
    jq -r "$filter" "$file"
    ;;
  *)
    exit 1
    ;;
esac
`;

const FAKE_NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$FAKE_DATA/calls.log"
exit "\${FAKE_NPM_EXIT:-0}"
`;

const FAKE_CARGO = `#!/usr/bin/env bash
echo "cargo@$(basename "$PWD") $*" >> "$FAKE_DATA/calls.log"
exit "\${FAKE_CARGO_EXIT:-0}"
`;

const tmpDirs: string[] = [];

// Title of a run dispatched by the script under test (see run-name in remote-check.yml).
const ownTitle = (target: string) => `Remote check (${target}) [__REQUEST_ID__]`;

const dispatchLine = (target: string) =>
  new RegExp(`^workflow run remote-check\\.yml --ref feat/test -f target=${target} -f request_id=[0-9a-f]{32}$`);

function fixture({
  branch = 'feat/test',
  changedFiles = { 'desktop/src/main.rs': 'fn main() { /* changed */ }\n' } as Record<string, string>,
  pushBranch = true,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-remote-check-'));
  tmpDirs.push(dir);
  const origin = path.join(dir, 'origin.git');
  const repo = path.join(dir, 'repo');
  const data = path.join(dir, 'data');
  const binDir = path.join(dir, 'path');

  const write = (rel: string, content: string, mode = 0o644) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, { mode });
  };

  fs.mkdirSync(data, { recursive: true });
  write('path/gh', FAKE_GH, 0o755);
  write('path/npm', FAKE_NPM, 0o755);
  write('path/cargo', FAKE_CARGO, 0o755);

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();

  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);

  write('repo/scripts/remote-check.sh', fs.readFileSync(path.join(repoRoot, 'scripts/remote-check.sh'), 'utf8'), 0o755);
  write('repo/README.md', '# init\n');
  write('repo/desktop/src/main.rs', 'fn main() {}\n');
  write('repo/tui/src/main.rs', 'fn main() {}\n');
  write('repo/packages/shared/src/index.ts', 'export {};\n');
  git('add', '.');
  git('commit', '-qm', 'init', '--no-verify');
  git('push', '-qu', 'origin', 'main');

  if (branch !== 'main') {
    git('checkout', '-qb', branch);
    for (const [file, content] of Object.entries(changedFiles)) {
      write(`repo/${file}`, content);
    }
    git('add', '.');
    git('commit', '-qm', 'change', '--no-verify');
    if (pushBranch) {
      git('push', '-qu', 'origin', branch);
    }
  }

  const headSha = git('rev-parse', 'HEAD');

  const script = path.join(repo, 'scripts/remote-check.sh');
  const options = (env: Record<string, string>) => ({
    cwd: repo,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_DATA: data,
      TILLR_REMOTE_GRACE_SECONDS: '0',
      TILLR_REMOTE_QUEUE_SECONDS: '0',
      TILLR_REMOTE_POLL_SECONDS: '0',
      TILLR_REMOTE_FORCE_LOCAL: '0',
      TILLR_REMOTE_NO_FALLBACK: '0',
      ...env,
    },
    timeout: 20_000,
  });

  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    spawnSync(script, args, { ...options(env), encoding: 'utf8' });

  const runAsync = (args: string[] = [], env: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(script, args, { ...options(env), stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stderr }));
    });

  const readLog = (name: string) => {
    const file = path.join(data, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
  };

  return { dir, origin, repo, data, headSha, write, git, run, runAsync, ghLog: () => readLog('gh.log'), calls: () => readLog('calls.log') };
}

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('remote-check.sh', () => {
  it('dispatches remotely with the requested target and skips local checks on success', () => {
    const f = fixture({ changedFiles: { 'desktop/src/main.rs': 'fn main() { println!("hi"); }\n' } });
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 101, head_sha: f.headSha, event: 'workflow_dispatch', status: 'in_progress', conclusion: null, display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.1.json', JSON.stringify({ status: 'in_progress', conclusion: null }));
    f.write('data/run.2.json', JSON.stringify({ status: 'completed', conclusion: 'success' }));

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog()).toContainEqual(expect.stringMatching(dispatchLine('desktop')));
    expect(f.calls()).toEqual([]);
  });

  it.each([
    ['active', 'in_progress', null],
    ['successful', 'completed', 'success'],
  ])('reuses an %s ci.yml pull_request run for HEAD when target is auto', (_label, status, conclusion) => {
    const f = fixture();
    f.write(
      'data/ci.json',
      JSON.stringify({
        workflow_runs: [{ id: 202, head_sha: f.headSha, event: 'pull_request', status, conclusion }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'success' }));

    const res = f.run(['auto']);
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog().some((line) => line.startsWith('workflow run '))).toBe(false);
    expect(res.stderr).toContain('reusing pull_request CI run 202');
    expect(f.calls()).toEqual([]);
  });

  it('does not reuse a failed ci.yml pull_request run', () => {
    const f = fixture();
    f.write(
      'data/ci.json',
      JSON.stringify({
        workflow_runs: [{ id: 203, head_sha: f.headSha, event: 'pull_request', status: 'completed', conclusion: 'failure' }],
      }),
    );
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 204, head_sha: f.headSha, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', display_title: ownTitle('auto') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'success' }));

    const res = f.run(['auto']);
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog()).toContainEqual(expect.stringMatching(dispatchLine('auto')));
    expect(f.calls()).toEqual([]);
  });

  it('exits non-zero without local fallback on real CI failure', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 303, head_sha: f.headSha, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'failure' }));

    const res = f.run(['desktop']);
    expect(res.status).toBe(1);
    expect(f.ghLog()).toContain('run view 303 --log-failed');
    expect(res.stdout).toContain('fake failure log');
    expect(f.calls()).toEqual([]);
  });

  it('falls back to local when gh auth fails', () => {
    const f = fixture({ changedFiles: { 'desktop/src/main.rs': 'fn main() { /* d */ }\n' } });
    const res = f.run(['desktop'], { FAKE_GH_AUTH_EXIT: '1' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('gh is not authenticated');
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('falls back to local when workflow dispatch fails', () => {
    const f = fixture({ changedFiles: { 'tui/src/main.rs': 'fn main() { /* t */ }\n' } });
    f.write('data/list.json', JSON.stringify({ workflow_runs: [] }));
    const res = f.run(['tui'], { FAKE_GH_DISPATCH_EXIT: '1' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('failed to dispatch');
    expect(f.calls()).toEqual([
      'cargo@tui fmt --check',
      'cargo@tui clippy --all-targets --locked -- -D warnings',
      'cargo@tui test --locked',
    ]);
  });

  it('falls back to local on grace timeout when dispatched run does not appear', () => {
    const f = fixture();
    f.write('data/list.json', JSON.stringify({ workflow_runs: [] }));
    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('did not appear');
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('cancels the dispatched run and falls back to local on queue timeout', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 404, head_sha: f.headSha, event: 'workflow_dispatch', status: 'queued', conclusion: null, display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'queued', conclusion: null }));

    const res = f.run(['desktop'], { TILLR_REMOTE_QUEUE_SECONDS: '0' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('stayed queued');
    expect(f.ghLog()).toContain('run cancel 404');
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('does not cancel a reused pull_request run on queue timeout', () => {
    const f = fixture();
    f.write(
      'data/ci.json',
      JSON.stringify({
        workflow_runs: [{ id: 405, head_sha: f.headSha, event: 'pull_request', status: 'queued', conclusion: null }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'queued', conclusion: null }));

    const res = f.run(['auto'], { TILLR_REMOTE_QUEUE_SECONDS: '0' });
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog().some((line) => line.startsWith('run cancel '))).toBe(false);
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('falls back to local on startup_failure conclusion', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 505, head_sha: f.headSha, event: 'workflow_dispatch', status: 'completed', conclusion: 'startup_failure', display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'startup_failure' }));

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('startup_failure');
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('falls back to local after 3 consecutive API errors while polling', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 606, head_sha: f.headSha, event: 'workflow_dispatch', status: 'in_progress', conclusion: null, display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.1.err', 'fail');
    f.write('data/run.2.err', 'fail');
    f.write('data/run.3.err', 'fail');

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('3 consecutive times');
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('falls back to local on a dirty tree and includes uncommitted files in auto detection', () => {
    const f = fixture({ changedFiles: { 'docs/notes.md': 'hello\n' } });
    f.write('repo/desktop/src/extra.rs', '// dirty\n');

    const res = f.run(['auto']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('uncommitted changes');
    expect(f.ghLog()).toEqual([]);
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('falls back to local on main branch', () => {
    const f = fixture({ branch: 'main' });
    const res = f.run(['node']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('other than main/master');
    expect(f.ghLog()).toEqual([]);
    expect(f.calls()).toEqual(['npm run build', 'npm test']);
  });

  it('exits non-zero instead of running locally when --no-fallback is set', () => {
    const f = fixture({ branch: 'main' });
    const res = f.run(['desktop', '--no-fallback']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('local fallback disabled');
    expect(f.calls()).toEqual([]);
  });

  it('skips both remote and local checks for docs-only auto changes', () => {
    const f = fixture({ changedFiles: { 'docs/readme.md': 'docs only\n' } });
    const res = f.run(['auto']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('no matching targets');
    expect(f.ghLog()).toEqual([]);
    expect(f.calls()).toEqual([]);
  });

  it('runs all three targets for packages/shared changes in auto mode', () => {
    const f = fixture({ changedFiles: { 'packages/shared/src/index.ts': 'export const x = 1;\n' } });
    const res = f.run(['auto', '--local']);
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog()).toEqual([]);
    expect(f.calls()).toEqual([
      'npm run build',
      'npm test',
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
      'cargo@tui fmt --check',
      'cargo@tui clippy --all-targets --locked -- -D warnings',
      'cargo@tui test --locked',
    ]);
  });

  it('runs only desktop for desktop/ changes in auto mode', () => {
    const f = fixture({ changedFiles: { 'desktop/src/main.rs': 'fn main() { let _ = 1; }\n' } });
    const res = f.run(['auto', '--local']);
    expect(res.status, res.stderr).toBe(0);
    expect(f.ghLog()).toEqual([]);
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('exits non-zero without local fallback when a CI run is cancelled', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 304, head_sha: f.headSha, event: 'workflow_dispatch', status: 'completed', conclusion: 'cancelled', display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'cancelled' }));

    const res = f.run(['desktop']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('was cancelled');
    expect(f.calls()).toEqual([]);
  });

  it('exits non-zero when a local fallback check fails', () => {
    const f = fixture({ branch: 'main' });
    const res = f.run(['desktop'], { FAKE_CARGO_EXIT: '1' });
    expect(res.status).toBe(1);
    expect(f.calls()).toEqual(['cargo@desktop fmt --check']);
  });

  it('auto-pushes an unpushed branch before dispatching remote checks', () => {
    const f = fixture({ pushBranch: false });
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.2.json',
      JSON.stringify({
        workflow_runs: [{ id: 707, head_sha: f.headSha, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', display_title: ownTitle('desktop') }],
      }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'completed', conclusion: 'success' }));

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    const remoteSha = execFileSync('git', ['rev-parse', 'refs/heads/feat/test'], {
      cwd: f.origin,
      encoding: 'utf8',
    }).trim();
    expect(remoteSha).toBe(f.headSha);
    expect(f.ghLog()).toContainEqual(expect.stringMatching(dispatchLine('desktop')));
    expect(f.calls()).toEqual([]);
  });

  it('falls back to local when pushing the branch fails', () => {
    const f = fixture({ pushBranch: false });
    f.write('origin.git/hooks/pre-receive', '#!/usr/bin/env bash\nexit 1\n', 0o755);

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('failed to push feat/test to origin');
    expect(f.ghLog().some((line) => line.startsWith('workflow run '))).toBe(false);
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  const foreignId = 'f'.repeat(32);
  const dispatchRun = (id: number, headSha: string, title: string) => ({
    id,
    head_sha: headSha,
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    display_title: title,
  });
  const completed = (conclusion: string) => JSON.stringify({ status: 'completed', conclusion });

  it.each([
    ['own first', 'failure', 'success', 1],
    ['own first', 'success', 'failure', 0],
    ['foreign first', 'failure', 'success', 1],
    ['foreign first', 'success', 'failure', 0],
  ])('follows its own run (%s, own %s, foreign %s)', (order, own, foreign, exitCode) => {
    const f = fixture();
    const runs = [
      dispatchRun(801, f.headSha, ownTitle('desktop')),
      dispatchRun(802, f.headSha, `Remote check (node) [${foreignId}]`),
    ];
    if (order === 'foreign first') runs.reverse();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write('data/list.2.json', JSON.stringify({ workflow_runs: runs }));
    f.write('data/run-801.json', completed(own));
    f.write('data/run-802.json', completed(foreign));

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(exitCode);
    expect(res.stderr).toContain(`CI run 801 ${own === 'success' ? 'succeeded' : 'failed'}`);
    const polled = f.ghLog().filter((line) => line.includes('/actions/runs/'));
    expect(polled.length).toBeGreaterThan(0);
    for (const line of polled) expect(line).toContain('/actions/runs/801 ');
    expect(f.calls()).toEqual([]);
  });

  it('ignores a foreign run with the same target and falls back to local', () => {
    const f = fixture();
    f.write('data/list.1.json', JSON.stringify({ workflow_runs: [] }));
    f.write(
      'data/list.json',
      JSON.stringify({ workflow_runs: [dispatchRun(803, f.headSha, `Remote check (desktop) [${foreignId}]`)] }),
    );
    f.write('data/run.json', JSON.stringify({ status: 'queued', conclusion: null }));

    const res = f.run(['desktop']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('did not appear');
    expect(f.ghLog().some((line) => line.includes('/actions/runs/803'))).toBe(false);
    expect(f.ghLog().some((line) => line.startsWith('run cancel '))).toBe(false);
    expect(f.calls()).toEqual([
      'cargo@desktop fmt --check',
      'cargo@desktop clippy --all-targets --locked -- -D warnings',
      'cargo@desktop test --locked',
    ]);
  });

  it('keeps two concurrent invocations on their own runs', async () => {
    const f = fixture();
    f.write(
      'data/list.json',
      JSON.stringify({
        workflow_runs: [
          dispatchRun(804, f.headSha, 'Remote check (node) [__REQUEST_ID_node__]'),
          dispatchRun(805, f.headSha, 'Remote check (desktop) [__REQUEST_ID_desktop__]'),
        ],
      }),
    );
    f.write('data/run-804.json', completed('success'));
    f.write('data/run-805.json', completed('failure'));

    const env = { FAKE_BARRIER: '2' };
    const [node, desktop] = await Promise.all([f.runAsync(['node'], env), f.runAsync(['desktop'], env)]);
    expect(node.status, node.stderr).toBe(0);
    expect(node.stderr).toContain('CI run 804 succeeded');
    expect(desktop.status, desktop.stderr).toBe(1);
    expect(desktop.stderr).toContain('CI run 805 failed');
    expect(f.calls()).toEqual([]);
  });

  it('declares request_id and uses both inputs in run-name in remote-check.yml', () => {
    const remoteYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/remote-check.yml'), 'utf8');
    expect(remoteYml).toMatch(/^      request_id:$/m);
    const runName = remoteYml.split('\n').find((line) => line.startsWith('run-name:'));
    expect(runName).toContain("inputs.target || 'auto'");
    expect(runName).toContain("inputs.request_id && format(' [{0}]', inputs.request_id) || ''");
  });

  it('keeps path filter regexes in sync across ci.yml, remote-check.yml, and remote-check.sh', () => {
    const ciYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    const remoteYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/remote-check.yml'), 'utf8');
    const script = fs.readFileSync(path.join(repoRoot, 'scripts/remote-check.sh'), 'utf8');
    for (const re of [
      "^(packages/shared/|package(-lock)?\\.json$|\\.github/workflows/ci\\.yml$|scripts/|dist-workspace\\.toml$|packaging/)",
      "^(packages/|tsconfig\\.base\\.json$)",
      "^desktop/",
      "^tui/",
    ]) {
      expect(ciYml).toContain(`'${re}'`);
      expect(remoteYml).toContain(`'${re}'`);
      expect(script).toContain(`'${re}'`);
    }
  });

  it('uses static job names and no macOS/Windows jobs in remote-check.yml', () => {
    const remoteYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/remote-check.yml'), 'utf8');
    const jobNameLines = remoteYml.split('\n').filter((line) => /^    name:/.test(line));
    expect(jobNameLines.length).toBeGreaterThanOrEqual(4);
    for (const line of jobNameLines) {
      expect(line).not.toContain('${{');
    }
    expect(remoteYml).toContain('name: "remote: daemon + mobile (build, test)"');
    expect(remoteYml).toContain('name: "remote: desktop (clippy, test)"');
    expect(remoteYml).toContain('name: "remote: tui (clippy, test)"');
    expect(remoteYml).not.toMatch(/^  (macos|windows):/m);
  });
});
