import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScheduleNotification } from '../src/notifications.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSystemdRunArgs,
  checkOrchRepoConfig,
  DEFAULT_ORCH_MAX_ISSUES,
  findNewOrchSummary,
  MAX_ORCH_MAX_ISSUES,
  ORCH_BINARY_NOT_FOUND_ERROR,
  parseGitHubRepoFromRemote,
  parseOrchRunOutcome,
  pollOrchRunStatus,
  readTailFile,
  resolveOrchBinary,
  ScheduleBusyError,
  SchedulerService,
  ScheduleStore,
  trySpawnViaSystemd,
  validateAction,
  validateCreateScheduleRequest,
} from '../src/scheduler/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createGitRepoWithOrigin(options?: {
  withRemoteConfig?: boolean;
  withWorkingTreeConfig?: boolean;
  remoteUrl?: string;
}): { bareDir: string; repoDir: string } {
  const root = makeTempDir('tillr-orch-git-');
  const bareDir = path.join(root, 'origin.git');
  const repoDir = path.join(root, 'repo');

  fs.mkdirSync(bareDir);
  git(['init', '--bare', '-b', 'main'], bareDir);
  git(['clone', bareDir, repoDir], root);
  git(['checkout', '-b', 'main'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  git(['add', 'README.md'], repoDir);
  git(['commit', '-m', 'init'], repoDir);
  git(['push', '-u', 'origin', 'main'], repoDir);
  git(['remote', 'set-head', 'origin', 'main'], repoDir);

  if (options?.withRemoteConfig) {
    fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.agents', 'orchestrator.toml'),
      '[orchestrator]\nmax_issues = 1\n',
      'utf8',
    );
    git(['add', '.agents/orchestrator.toml'], repoDir);
    git(['commit', '-m', 'add orch config'], repoDir);
    git(['push', 'origin', 'main'], repoDir);
  } else if (options?.withWorkingTreeConfig) {
    fs.mkdirSync(path.join(repoDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.agents', 'orchestrator.toml'),
      '[orchestrator]\nmax_issues = 1\n',
      'utf8',
    );
  }

  return { bareDir, repoDir };
}

function writeFakeOrchScript(scriptBody: string): string {
  const binDir = makeTempDir('tillr-fake-orch-');
  const scriptPath = path.join(binDir, 'orch');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return scriptPath;
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe('orch action validation', () => {
  it('accepts valid orch actions with default and explicit maxIssues', () => {
    expect(DEFAULT_ORCH_MAX_ISSUES).toBe(1);
    expect(MAX_ORCH_MAX_ISSUES).toBe(20);

    const minimal = validateAction({ kind: 'orch', cwd: '  /tmp/repo  ' });
    expect(minimal).toEqual({ ok: true, value: { kind: 'orch', cwd: '/tmp/repo' } });

    const withMin = validateAction({ kind: 'orch', cwd: '/tmp/repo', maxIssues: 1 });
    expect(withMin).toEqual({ ok: true, value: { kind: 'orch', cwd: '/tmp/repo', maxIssues: 1 } });

    const withMax = validateAction({ kind: 'orch', cwd: '/tmp/repo', maxIssues: 20 });
    expect(withMax).toEqual({ ok: true, value: { kind: 'orch', cwd: '/tmp/repo', maxIssues: 20 } });

    const createReq = validateCreateScheduleRequest({
      name: 'Nightly Orch',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: '/tmp/repo', maxIssues: 3 },
    });
    expect(createReq.ok).toBe(true);
  });

  it('rejects invalid cwd and maxIssues values', () => {
    expect(validateAction({ kind: 'orch', cwd: '' }).ok).toBe(false);
    expect(validateAction({ kind: 'orch', cwd: '   ' }).ok).toBe(false);
    expect(validateAction({ kind: 'orch' }).ok).toBe(false);

    for (const bad of [0, -1, 1.5, 21, '2', Number.NaN, Number.POSITIVE_INFINITY, null]) {
      const res = validateAction({ kind: 'orch', cwd: '/tmp/repo', maxIssues: bad });
      expect(res.ok, `expected maxIssues=${String(bad)} to be invalid`).toBe(false);
    }
  });
});

describe('orch preflight helpers', () => {
  it('resolves orch binary from PATH or explicit path and errors clearly when missing', () => {
    const emptyDir = makeTempDir('tillr-empty-path-');
    expect(() => resolveOrchBinary({ binary: 'orch', pathEnv: emptyDir })).toThrow(
      ORCH_BINARY_NOT_FOUND_ERROR,
    );

    const fakeBin = writeFakeOrchScript('process.exit(0);');
    expect(resolveOrchBinary({ binary: fakeBin })).toBe(fakeBin);
    expect(resolveOrchBinary({ binary: 'orch', pathEnv: path.dirname(fakeBin) })).toBe(fakeBin);

    const nonExec = path.join(emptyDir, 'orch');
    fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    expect(() => resolveOrchBinary({ binary: nonExec })).toThrow(ORCH_BINARY_NOT_FOUND_ERROR);
  });

  it('rejects missing .agents/orchestrator.toml on origin/main even if present in working tree', async () => {
    const { repoDir } = createGitRepoWithOrigin({
      withRemoteConfig: false,
      withWorkingTreeConfig: true,
    });
    const res = await checkOrchRepoConfig(repoDir);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('.agents/orchestrator.toml not found on origin/main');
      expect(res.error).toContain('working tree');
    }
  });

  it('accepts .agents/orchestrator.toml on origin/main and fetches once when local ref is stale', async () => {
    const { bareDir, repoDir } = createGitRepoWithOrigin({ withRemoteConfig: false });

    // Push config from a second clone so repoDir's origin/main is initially stale.
    const otherDir = path.join(makeTempDir('tillr-orch-other-'), 'clone');
    git(['clone', bareDir, otherDir], path.dirname(otherDir));
    fs.mkdirSync(path.join(otherDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, '.agents', 'orchestrator.toml'),
      '[orchestrator]\nmax_issues = 2\n',
      'utf8',
    );
    git(['add', '.agents/orchestrator.toml'], otherDir);
    git(['commit', '-m', 'add remote orch config'], otherDir);
    git(['push', 'origin', 'main'], otherDir);

    const res = await checkOrchRepoConfig(repoDir);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.branch).toBe('main');
      expect(res.configText).toContain('max_issues = 2');
    }
  });

  it('fails cleanly for non-git directories', async () => {
    const dir = makeTempDir('tillr-not-git-');
    const res = await checkOrchRepoConfig(dir);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Cannot determine origin default branch');
    }
  });

  it('preserves slash-containing origin default branch names like release/1.0', async () => {
    const res = await checkOrchRepoConfig('/fake/repo', {
      gitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          return { exitCode: 0, stdout: 'refs/remotes/origin/release/1.0\n', stderr: '' };
        }
        if (args[0] === 'show' && args[1] === 'origin/release/1.0:.agents/orchestrator.toml') {
          return { exitCode: 0, stdout: '[orchestrator]\nmax_issues = 4\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected args' };
      },
    });
    expect(res).toEqual({
      ok: true,
      branch: 'release/1.0',
      configText: '[orchestrator]\nmax_issues = 4\n',
    });
  });
});

describe('systemd-run launcher helpers', () => {
  it('passes safe env vars via --setenv and excludes secrets', () => {
    const args = buildSystemdRunArgs('tillr-orch-abc', '/repo', ['/usr/bin/node', 'index.js'], {
      PATH: '/custom/bin:/usr/bin',
      HOME: '/home/dev',
      USER: 'dev',
      XDG_CONFIG_HOME: '/home/dev/.config',
      TILLR_ORCH_BIN: '/opt/bin/orch',
      GITHUB_TOKEN: 'ghp_secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-secret',
      EMPTY_VAR: '',
    });
    expect(args).toContain('--setenv=PATH=/custom/bin:/usr/bin');
    expect(args).toContain('--setenv=HOME=/home/dev');
    expect(args).toContain('--setenv=USER=dev');
    expect(args).toContain('--setenv=XDG_CONFIG_HOME=/home/dev/.config');
    expect(args).toContain('--setenv=TILLR_ORCH_BIN=/opt/bin/orch');
    expect(args.some((a) => a.includes('GITHUB_TOKEN') || a.includes('ghp_secret'))).toBe(false);
    expect(args.some((a) => a.includes('ANTHROPIC_API_KEY') || a.includes('sk-ant-secret'))).toBe(false);
    expect(args.some((a) => a.includes('OPENAI_API_KEY'))).toBe(false);
    expect(args.slice(-3)).toEqual(['--', '/usr/bin/node', 'index.js']);
  });

  it('kills systemd-run on timeout and avoids fallback if unit is already active', async () => {
    let killedSignal: string | undefined;
    const fakeChild = Object.assign(new EventEmitter(), {
      kill: (sig: string) => {
        killedSignal = sig;
        return true;
      },
    });
    const ok = await trySpawnViaSystemd('tillr-orch-test', '/repo', ['node', 'run.js'], {
      timeoutMs: 25,
      spawnFn: (() => fakeChild) as unknown as typeof import('node:child_process').spawn,
      isUnitActiveFn: async () => true,
      env: { PATH: '/usr/bin' },
    });
    expect(killedSignal).toBe('SIGTERM');
    expect(ok).toBe(true);
  });

  it('kills systemd-run on timeout and avoids fallback when pid.json already exists', async () => {
    const dir = makeTempDir('tillr-systemd-pid-');
    const pidPath = path.join(dir, 'pid.json');
    fs.writeFileSync(pidPath, JSON.stringify({ wrapperPid: 1, childPid: 2, startedAt: new Date().toISOString() }));
    let killed = false;
    const fakeChild = Object.assign(new EventEmitter(), {
      kill: () => {
        killed = true;
        return true;
      },
    });
    const ok = await trySpawnViaSystemd('tillr-orch-pid', '/repo', ['node', 'run.js'], {
      timeoutMs: 25,
      pidPath,
      spawnFn: (() => fakeChild) as unknown as typeof import('node:child_process').spawn,
      isUnitActiveFn: async () => false,
    });
    expect(killed).toBe(true);
    expect(ok).toBe(true);
  });

  it('falls back when systemd-run times out and unit is inactive or errors', async () => {
    let killed = false;
    const fakeChild = Object.assign(new EventEmitter(), {
      kill: () => {
        killed = true;
        return true;
      },
    });
    const timedOut = await trySpawnViaSystemd('tillr-orch-dead', '/repo', ['node', 'run.js'], {
      timeoutMs: 25,
      spawnFn: (() => fakeChild) as unknown as typeof import('node:child_process').spawn,
      isUnitActiveFn: async () => false,
    });
    expect(killed).toBe(true);
    expect(timedOut).toBe(false);

    const erroredChild = Object.assign(new EventEmitter(), { kill: () => true });
    const erroredPromise = trySpawnViaSystemd('tillr-orch-err', '/repo', ['node', 'run.js'], {
      timeoutMs: 500,
      spawnFn: (() => erroredChild) as unknown as typeof import('node:child_process').spawn,
      isUnitActiveFn: async () => false,
    });
    erroredChild.emit('error', new Error('ENOENT'));
    expect(await erroredPromise).toBe(false);
  });
});

describe('parseGitHubRepoFromRemote', () => {
  it('parses HTTPS, SCP SSH, and ssh:// remotes', () => {
    expect(parseGitHubRepoFromRemote('https://github.com/octocat/hello-world.git')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
    });
    expect(parseGitHubRepoFromRemote('https://github.com/octocat/hello-world')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
    });
    expect(parseGitHubRepoFromRemote('git@github.com:octocat/hello-world.git')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
    });
    expect(parseGitHubRepoFromRemote('ssh://git@github.com/octocat/hello-world.git')).toEqual({
      owner: 'octocat',
      repo: 'hello-world',
    });
    expect(parseGitHubRepoFromRemote('https://gitlab.com/octocat/hello-world.git')).toBeNull();
  });
});

describe('parseOrchRunOutcome', () => {
  const httpsRepo = parseGitHubRepoFromRemote('https://github.com/acme/widget.git');
  const sshRepo = parseGitHubRepoFromRemote('git@github.com:acme/widget.git');

  it('maps merged, auto_merge, needs_human, parked, ci_timeout, review_error, and error', () => {
    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 10, pr: 11, outcome: 'pr', verdict: 'pass', merge: 'now' }],
        output: '',
        githubRepo: httpsRepo,
      }),
    ).toEqual({
      runStatus: 'completed',
      orchOutcome: 'merged',
      orchItems: [
        {
          issueNumber: 10,
          issueUrl: 'https://github.com/acme/widget/issues/10',
          prNumber: 11,
          prUrl: 'https://github.com/acme/widget/pull/11',
          outcome: 'merged',
        },
      ],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 12, pr: 13, outcome: 'pr', verdict: 'pass', merge: 'auto' }],
        output: '',
        githubRepo: sshRepo,
      }),
    ).toEqual({
      runStatus: 'completed',
      orchOutcome: 'auto_merge',
      orchItems: [
        {
          issueNumber: 12,
          issueUrl: 'https://github.com/acme/widget/issues/12',
          prNumber: 13,
          prUrl: 'https://github.com/acme/widget/pull/13',
          outcome: 'auto_merge',
        },
      ],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [
          {
            issue: 14,
            pr: 15,
            outcome: 'pr',
            verdict: 'pass',
            merge: 'human',
            why: 'touches auth',
          },
        ],
        output: '',
        githubRepo: httpsRepo,
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'needs_human',
      orchItems: [{ issueNumber: 14, prNumber: 15, outcome: 'needs_human', reason: 'touches auth' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 16, pr: 17, outcome: 'pr', verdict: 'needs-human', why: 'flake' }],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'needs_human',
      orchItems: [{ issueNumber: 16, prNumber: 17, outcome: 'needs_human', reason: 'flake' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 18, outcome: 'parked', reason: 'blocked upstream' }],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'parked',
      orchItems: [{ issueNumber: 18, outcome: 'parked', reason: 'blocked upstream' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 19, pr: 20, outcome: 'pr', verdict: 'parked', reason: 'max rounds' }],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'parked',
      orchItems: [{ issueNumber: 19, prNumber: 20, outcome: 'parked', reason: 'max rounds' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [{ issue: 21, pr: 22, outcome: 'pr', verdict: 'ci-timeout' }],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'ci_timeout',
      orchItems: [{ issueNumber: 21, prNumber: 22, outcome: 'ci_timeout' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [
          { issue: 23, pr: 24, outcome: 'pr', verdict: 'review-error', reason: 'reviewer crashed' },
        ],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'failed',
      orchOutcome: 'review_error',
      error: 'reviewer crashed',
      orchItems: [
        { issueNumber: 23, prNumber: 24, outcome: 'review_error', reason: 'reviewer crashed' },
      ],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 1,
        signal: null,
        summaryJson: [{ issue: 25, outcome: 'error', reason: 'git push failed' }],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'failed',
      orchOutcome: 'error',
      error: 'git push failed',
      orchItems: [{ issueNumber: 25, outcome: 'error', reason: 'git push failed' }],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 1,
        signal: null,
        summaryJson: null,
        output: 'first line\nboom fatal error\n',
      }),
    ).toMatchObject({
      runStatus: 'failed',
      orchOutcome: 'error',
      orchItems: [],
      error: 'orch exited with code 1: boom fatal error',
    });

    expect(
      parseOrchRunOutcome({
        exitCode: null,
        signal: null,
        summaryJson: null,
        output: '',
        spawnError: 'ENOENT',
      }),
    ).toEqual({
      runStatus: 'failed',
      orchOutcome: 'error',
      orchItems: [],
      error: 'ENOENT',
    });
  });

  it('handles mixed, same-outcome multi-issue, no_ready_issues, and deferred_locked', () => {
    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [
          { issue: 1, pr: 10, outcome: 'pr', verdict: 'pass', merge: 'now' },
          { issue: 2, outcome: 'parked', reason: 'needs spec' },
        ],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'mixed',
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [
          { issue: 1, pr: 10, outcome: 'pr', verdict: 'pass', merge: 'now' },
          { issue: 2, pr: 11, outcome: 'pr', verdict: 'pass', merge: 'now' },
        ],
        output: '',
      }),
    ).toMatchObject({
      runStatus: 'completed',
      orchOutcome: 'merged',
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: null,
        output: 'no ready issues',
      }),
    ).toEqual({
      runStatus: 'completed',
      orchOutcome: 'no_ready_issues',
      orchItems: [],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 0,
        signal: null,
        summaryJson: [],
        output: '',
      }),
    ).toEqual({
      runStatus: 'completed',
      orchOutcome: 'no_ready_issues',
      orchItems: [],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 2,
        signal: null,
        summaryJson: null,
        output: 'deferred: another orch run is active',
      }),
    ).toEqual({
      runStatus: 'completed',
      orchOutcome: 'deferred_locked',
      orchItems: [],
    });

    expect(
      parseOrchRunOutcome({
        exitCode: 2,
        signal: null,
        summaryJson: null,
        output: 'usage: orch run [-h]\norch run: error: unrecognized arguments: --bad',
      }),
    ).toMatchObject({
      runStatus: 'failed',
      orchOutcome: 'error',
      orchItems: [],
      error: 'orch exited with code 2: orch run: error: unrecognized arguments: --bad',
    });
  });

  it('detects runner death without exit.json via dead PID and inactive systemd unit', async () => {
    const stateDir = makeTempDir('tillr-dead-runner-');
    fs.writeFileSync(
      path.join(stateDir, 'pid.json'),
      JSON.stringify({ wrapperPid: 999_999, childPid: 999_998, startedAt: new Date().toISOString() }),
    );
    const deadPidResult = await pollOrchRunStatus({
      runId: 'r1',
      jobId: 'j1',
      cwd: stateDir,
      maxIssues: 1,
      stateDir,
      startedAt: new Date().toISOString(),
      existingRunDirs: [],
    });
    expect(deadPidResult).toMatchObject({
      done: true,
      runStatus: 'failed',
      orchOutcome: 'error',
      error: 'orch process terminated unexpectedly',
    });

    // Even when PID is alive (process.pid), inactive systemd unit must win to avoid PID reuse bugs.
    fs.writeFileSync(
      path.join(stateDir, 'pid.json'),
      JSON.stringify({ wrapperPid: process.pid, childPid: process.pid, startedAt: new Date().toISOString() }),
    );
    const inactiveUnitResult = await pollOrchRunStatus(
      {
        runId: 'r2',
        jobId: 'j2',
        cwd: stateDir,
        maxIssues: 1,
        stateDir,
        startedAt: new Date().toISOString(),
        existingRunDirs: [],
        unitName: 'tillr-orch-r2',
      },
      { isUnitActiveFn: async () => false },
    );
    expect(inactiveUnitResult).toMatchObject({
      done: true,
      runStatus: 'failed',
      orchOutcome: 'error',
      error: 'orch process terminated unexpectedly',
    });
  });

  it('finds new summary.json ignoring existing run dirs and reads tail UTF-8 safely', () => {
    const cwd = makeTempDir('tillr-summary-');
    const oldDir = path.join(cwd, '.runs', '20260101-000000-run');
    const newDir = path.join(cwd, '.runs', '20261227-120000-run');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'summary.json'), JSON.stringify([{ issue: 1 }]));
    fs.writeFileSync(path.join(newDir, 'summary.json'), JSON.stringify([{ issue: 2 }]));

    const found = findNewOrchSummary(cwd, ['20260101-000000-run'], new Date().toISOString());
    expect(found).toEqual([{ issue: 2 }]);

    const logFile = path.join(cwd, 'big.log');
    fs.writeFileSync(logFile, 'a'.repeat(50) + '€'.repeat(50), 'utf8');
    const tail = readTailFile(logFile, 64);
    expect(tail.startsWith('... [output truncated]\n')).toBe(true);
    expect(tail.includes('\uFFFD')).toBe(false);
  });
});

describe('SchedulerService detached orch execution & restart reattachment', () => {
  it('passes only ["run", "--max", "<n>"], survives scheduler.stop(), and reattaches on restart', async () => {
    const { repoDir } = createGitRepoWithOrigin({ withRemoteConfig: true });
    git(['remote', 'set-url', 'origin', 'https://github.com/acme/demo.git'], repoDir);

    const storeDir = makeTempDir('tillr-orch-store-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const markerDir = makeTempDir('tillr-orch-markers-');
    const argsFile = path.join(markerDir, 'args.json');
    const startedFile = path.join(markerDir, 'started.json');
    const releaseFile = path.join(markerDir, 'release');

    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      const path = require('node:path');
      fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
      fs.writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ pid: process.pid }));
      const check = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(check, 25);
          return;
        }
        const runDir = path.join(process.cwd(), '.runs', '20261227-220000-run');
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(
          path.join(runDir, 'summary.json'),
          JSON.stringify([{ issue: 42, pr: 99, outcome: 'pr', verdict: 'pass', merge: 'now' }]),
        );
        process.stdout.write('orch finished issue 42\\n');
        process.exit(0);
      };
      check();
    `);

    const scheduler1 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    scheduler1.start();
    const job = await scheduler1.createJob({
      name: 'Orch Reattach',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: repoDir, maxIssues: 3 },
    });
    const run = await scheduler1.runNow(job.id);

    await waitForCondition(() => fs.existsSync(startedFile));
    const started = JSON.parse(fs.readFileSync(startedFile, 'utf8')) as { pid: number };
    const passedArgs = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
    expect(passedArgs).toEqual(['run', '--max', '3']);

    // Stop scheduler1 while orch is still running.
    scheduler1.stop();
    await new Promise((r) => setTimeout(r, 100));
    expect(isPidAlive(started.pid)).toBe(true);

    // Release orch and start scheduler2 to reattach.
    const scheduler2 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    scheduler2.start();
    expect(scheduler2.getJob(job.id)?.status).toBe('running');
    expect(scheduler2.getRuns(job.id)[0]?.status).toBe('running');
    expect(scheduler2.getRuns(job.id)[0]?.error).toBeUndefined();

    fs.writeFileSync(releaseFile, 'go\n', 'utf8');

    await waitForCondition(() => scheduler2.getRuns(job.id)[0]?.status === 'completed');
    const finalRun = scheduler2.getRuns(job.id)[0];
    expect(finalRun.id).toBe(run.id);
    expect(finalRun.orchOutcome).toBe('merged');
    expect(finalRun.issueNumber).toBe(42);
    expect(finalRun.output).toContain('orch finished issue 42');
    expect(finalRun.orchItems).toEqual([
      {
        issueNumber: 42,
        issueUrl: 'https://github.com/acme/demo/issues/42',
        prNumber: 99,
        prUrl: 'https://github.com/acme/demo/pull/99',
        outcome: 'merged',
      },
    ]);
    expect(scheduler2.getJob(job.id)?.lastError).toBeUndefined();
    expect(new ScheduleStore(storePath).load().activeOrchRuns ?? {}).toEqual({});

    scheduler2.stop();
  });

  it('finalizes immediately on restart when orch finished while daemon was stopped', async () => {
    const { repoDir } = createGitRepoWithOrigin({ withRemoteConfig: true });
    const storeDir = makeTempDir('tillr-orch-store2-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const markerDir = makeTempDir('tillr-orch-markers2-');
    const startedFile = path.join(markerDir, 'started');
    const releaseFile = path.join(markerDir, 'release');

    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      const path = require('node:path');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const check = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(check, 20);
          return;
        }
        const runDir = path.join(process.cwd(), '.runs', '20261227-220100-run');
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(
          path.join(runDir, 'summary.json'),
          JSON.stringify([{ issue: 7, pr: 8, outcome: 'pr', verdict: 'pass', merge: 'auto' }]),
        );
        process.exit(0);
      };
      check();
    `);

    const scheduler1 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    scheduler1.start();
    const job = await scheduler1.createJob({
      name: 'Orch Finish While Stopped',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: repoDir },
    });
    const run = await scheduler1.runNow(job.id);
    await waitForCondition(() => fs.existsSync(startedFile));
    const activeRecord = new ScheduleStore(storePath).load().activeOrchRuns?.[run.id];
    expect(activeRecord).toBeDefined();

    scheduler1.stop();
    fs.writeFileSync(releaseFile, 'go\n', 'utf8');
    await waitForCondition(() =>
      fs.existsSync(path.join(activeRecord!.stateDir, 'exit.json')),
    );

    const scheduler2 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 5_000, // Long interval proves immediate check on start().
      orchUseSystemdRun: false,
    });
    scheduler2.start();
    await scheduler2.waitForIdle();

    const finalRun = scheduler2.getRuns(job.id)[0];
    expect(finalRun.status).toBe('completed');
    expect(finalRun.orchOutcome).toBe('auto_merge');
    expect(finalRun.error).toBeUndefined();
    expect(scheduler2.getJob(job.id)?.lastError).toBeUndefined();
    expect(fs.existsSync(activeRecord!.stateDir)).toBe(false);

    scheduler2.stop();
  });

  it('treats exit 2 (deferred_locked) and exit 0 with no summary (no_ready_issues) as completed', async () => {
    const { repoDir } = createGitRepoWithOrigin({ withRemoteConfig: true });
    const storeDir = makeTempDir('tillr-orch-store3-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const notifications: Array<Omit<ScheduleNotification, 'id' | 'createdAt' | 'read'>> = [];

    const lockedOrch = writeFakeOrchScript(`
      process.stdout.write('another orch run is active\\n');
      process.exit(2);
    `);
    const idleOrch = writeFakeOrchScript(`
      process.stdout.write('no ready issues\\n');
      process.exit(0);
    `);

    const s1 = new SchedulerService({
      storePath,
      orchBinary: lockedOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 25,
      orchUseSystemdRun: false,
      notificationStore: { push: (n) => notifications.push(n) },
    });
    s1.start();
    const job = await s1.createJob({
      name: 'Orch Soft Outcomes',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: repoDir },
    });
    await s1.runNow(job.id);
    await waitForCondition(() => s1.getRuns(job.id)[0]?.status === 'completed');
    expect(s1.getRuns(job.id)[0].orchOutcome).toBe('deferred_locked');
    expect(s1.getJob(job.id)?.lastError).toBeUndefined();
    s1.stop();

    const s2 = new SchedulerService({
      storePath,
      orchBinary: idleOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 25,
      orchUseSystemdRun: false,
      notificationStore: { push: (n) => notifications.push(n) },
    });
    s2.start();
    await s2.runNow(job.id);
    await waitForCondition(() => s2.getRuns(job.id).length === 2 && s2.getRuns(job.id)[0].status === 'completed');
    expect(s2.getRuns(job.id)[0].orchOutcome).toBe('no_ready_issues');
    expect(s2.getJob(job.id)?.lastError).toBeUndefined();
    s2.stop();

    const completedKinds = notifications.map((n) => n.kind);
    expect(completedKinds).not.toContain('schedule_failed');
    expect(completedKinds.filter((k) => k === 'schedule_completed')).toHaveLength(2);
  });

  it('fails cleanly with actionable error when remote config is missing', async () => {
    const { repoDir } = createGitRepoWithOrigin({
      withRemoteConfig: false,
      withWorkingTreeConfig: true,
    });
    const storeDir = makeTempDir('tillr-orch-store4-');
    const storePath = path.join(storeDir, 'schedules.json');
    const fakeOrch = writeFakeOrchScript('process.exit(0);');
    const notifications: Array<Omit<ScheduleNotification, 'id' | 'createdAt' | 'read'>> = [];

    const scheduler = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: path.join(storeDir, 'orch-runs'),
      orchPollIntervalMs: 25,
      orchUseSystemdRun: false,
      notificationStore: { push: (n) => notifications.push(n) },
    });
    scheduler.start();
    const job = await scheduler.createJob({
      name: 'Orch Missing Config',
      trigger: { kind: 'at', runAt: new Date(Date.now() + 60_000).toISOString() },
      action: { kind: 'orch', cwd: repoDir },
    });
    await scheduler.runNow(job.id);
    await scheduler.waitForIdle();

    const run = scheduler.getRuns(job.id)[0];
    expect(run.status).toBe('failed');
    expect(run.orchOutcome).toBe('error');
    expect(run.error).toContain('.agents/orchestrator.toml not found on origin/main');
    expect(scheduler.getJob(job.id)?.lastError).toContain('.agents/orchestrator.toml');
    expect(notifications.some((n) => n.kind === 'schedule_failed')).toBe(true);
    scheduler.stop();
  });

  it('keeps paused reattached orch job in activeJobs so resumeJob/runNow throw ScheduleBusyError', async () => {
    const { repoDir } = createGitRepoWithOrigin({ withRemoteConfig: true });
    const storeDir = makeTempDir('tillr-orch-pause-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const markerDir = makeTempDir('tillr-orch-pause-markers-');
    const startedFile = path.join(markerDir, 'started');
    const releaseFile = path.join(markerDir, 'release');

    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
      const check = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(check, 20);
          return;
        }
        process.exit(0);
      };
      check();
    `);

    const s1 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    s1.start();
    const job = await s1.createJob({
      name: 'Orch Paused Reattach',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: repoDir },
    });
    await s1.runNow(job.id);
    await waitForCondition(() => fs.existsSync(startedFile));
    s1.pauseJob(job.id);
    s1.stop();

    const s2 = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    s2.start();
    expect(s2.getJob(job.id)?.status).toBe('paused');
    expect(() => s2.resumeJob(job.id)).toThrow(ScheduleBusyError);
    await expect(s2.runNow(job.id)).rejects.toThrow(ScheduleBusyError);

    fs.writeFileSync(releaseFile, 'go\n', 'utf8');
    await waitForCondition(() => s2.getRuns(job.id)[0]?.status === 'completed');
    expect(s2.getJob(job.id)?.status).toBe('paused');
    s2.stop();
  });

  it('stops watching and drops activeOrchRuns on deleteJob without killing detached orch', async () => {
    const { repoDir } = createGitRepoWithOrigin({ withRemoteConfig: true });
    const storeDir = makeTempDir('tillr-orch-delete-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const orphanDir = path.join(stateRoot, 'stale-orphan-dir');
    fs.mkdirSync(orphanDir, { recursive: true });
    const markerDir = makeTempDir('tillr-orch-delete-markers-');
    const startedFile = path.join(markerDir, 'started.json');
    const releaseFile = path.join(markerDir, 'release');

    const fakeOrch = writeFakeOrchScript(`
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ pid: process.pid }));
      const check = () => {
        if (!fs.existsSync(${JSON.stringify(releaseFile)})) {
          setTimeout(check, 20);
          return;
        }
        process.exit(0);
      };
      check();
    `);

    const s = new SchedulerService({
      storePath,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 30,
      orchUseSystemdRun: false,
    });
    s.start();
    // Orphan dir not referenced by any activeOrchRuns entry is pruned at startup.
    expect(fs.existsSync(orphanDir)).toBe(false);

    const job = await s.createJob({
      name: 'Orch Delete Active',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: repoDir },
    });
    await s.runNow(job.id);
    await waitForCondition(() => fs.existsSync(startedFile));
    const started = JSON.parse(fs.readFileSync(startedFile, 'utf8')) as { pid: number };

    s.deleteJob(job.id);
    expect(new ScheduleStore(storePath).load().activeOrchRuns ?? {}).toEqual({});
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(started.pid)).toBe(true);

    fs.writeFileSync(releaseFile, 'go\n', 'utf8');
    await waitForCondition(() => !isPidAlive(started.pid));
    s.stop();
  });

  it('records startedAt on ActiveOrchRunRecord after preflight rather than run.triggeredAt', async () => {
    const storeDir = makeTempDir('tillr-orch-clock-');
    const storePath = path.join(storeDir, 'schedules.json');
    const stateRoot = path.join(storeDir, 'orch-runs');
    const markerDir = makeTempDir('tillr-orch-clock-markers-');
    const startedFile = path.join(markerDir, 'started');
    let clock = Date.parse('2026-12-27T22:00:00.000Z');
    const fakeOrch = writeFakeOrchScript(`
      require('node:fs').writeFileSync(${JSON.stringify(startedFile)}, '1');
      process.exit(0);
    `);

    const s = new SchedulerService({
      storePath,
      now: () => clock,
      orchBinary: fakeOrch,
      orchStateRoot: stateRoot,
      orchPollIntervalMs: 5_000,
      orchUseSystemdRun: false,
      orchGitRunner: async (args) => {
        if (args[0] === 'symbolic-ref') {
          // Simulate slow preflight advancing clock by 25 seconds.
          clock += 25_000;
          return { exitCode: 0, stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'show') {
          return { exitCode: 0, stdout: '[orchestrator]\n', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: '' };
      },
    });
    s.start();
    const job = await s.createJob({
      name: 'Orch Clock',
      trigger: { kind: 'interval', everyMs: 60_000 },
      action: { kind: 'orch', cwd: storeDir },
    });
    const run = await s.runNow(job.id);
    await waitForCondition(() => fs.existsSync(startedFile));
    const record = new ScheduleStore(storePath).load().activeOrchRuns?.[run.id];
    expect(record?.startedAt).toBe('2026-12-27T22:00:25.000Z');
    expect(run.triggeredAt).toBe('2026-12-27T22:00:00.000Z');
    s.stop();
  });
});
