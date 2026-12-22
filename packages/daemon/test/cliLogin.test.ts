import { describe, it, expect, vi } from 'vitest';
import {
  CliLoginService,
  detectCliLogin,
  parseAgyLoginStatus,
  parseClaudeAuthStatus,
  parseCodexLoginStatus,
  parseOpencodeAuthList,
  type CliRunner,
} from '../src/cliLogin.js';

describe('cli login parsers', () => {
  it('reads claude auth status JSON', () => {
    expect(parseClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}')).toBe('logged-in');
    expect(parseClaudeAuthStatus('{"loggedIn":false}')).toBe('logged-out');
    expect(parseClaudeAuthStatus('not json')).toBe('unknown');
  });

  it('reads codex login status exit code and output', () => {
    expect(
      parseCodexLoginStatus({ stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
    expect(
      parseCodexLoginStatus({ stdout: '', stderr: 'Not logged in', exitCode: 1 }),
    ).toBe('logged-out');
    expect(
      parseCodexLoginStatus({ stdout: '', stderr: 'boom', exitCode: 1 }),
    ).toBe('unknown');
    expect(
      parseCodexLoginStatus({ stdout: '', stderr: '', exitCode: 1, spawnError: 'ENOENT' }),
    ).toBe('unknown');
  });

  it('reads opencode auth list', () => {
    expect(
      parseOpencodeAuthList({ stdout: 'OpenAI  OpenAI  stored\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
    expect(
      parseOpencodeAuthList({ stdout: '1 credential\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
    expect(
      parseOpencodeAuthList({ stdout: '0 credentials\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-out');
    expect(parseOpencodeAuthList({ stdout: '  \n', stderr: '', exitCode: 0 })).toBe('logged-out');
    expect(
      parseOpencodeAuthList({
        stdout: 'Credentials ~/.local/share/opencode/auth.json\n',
        stderr: '',
        exitCode: 0,
      }),
    ).toBe('unknown');
    expect(
      parseOpencodeAuthList({ stdout: '', stderr: 'No credentials', exitCode: 1 }),
    ).toBe('logged-out');
    expect(
      parseOpencodeAuthList({ stdout: '', stderr: 'oops', exitCode: 1 }),
    ).toBe('unknown');
  });

  it('reads agy login --status exit code and message', () => {
    expect(
      parseAgyLoginStatus({ stdout: 'Signed in as user@example.com\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
    expect(
      parseAgyLoginStatus({ stdout: '', stderr: 'Not signed in\n', exitCode: 1 }),
    ).toBe('logged-out');
    expect(parseAgyLoginStatus({ stdout: '', stderr: '', exitCode: 1 })).toBe('unknown');
    expect(
      parseAgyLoginStatus({ stdout: '', stderr: '', exitCode: 1, spawnError: 'ENOENT' }),
    ).toBe('unknown');
  });
});

describe('detectCliLogin', () => {
  it('uses the right command per agent without reading credential files', async () => {
    const calls: Array<{ binary: string; args: string[] }> = [];
    const runner: CliRunner = async (binary, args) => {
      calls.push({ binary, args });
      if (binary === 'claude') {
        return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
      }
      if (binary === 'codex') return { stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 0 };
      if (binary === 'agy') return { stdout: '', stderr: '', exitCode: 0 };
      return { stdout: 'OpenAI  OpenAI  stored\n', stderr: '', exitCode: 0 };
    };

    expect(await detectCliLogin('claude', runner)).toBe('logged-in');
    expect(await detectCliLogin('codex', runner)).toBe('logged-in');
    expect(await detectCliLogin('agy', runner)).toBe('logged-in');
    expect(await detectCliLogin('opencode', runner)).toBe('logged-in');

    expect(calls).toContainEqual({ binary: 'claude', args: ['auth', 'status'] });
    expect(calls).toContainEqual({ binary: 'codex', args: ['login', 'status'] });
    expect(calls).toContainEqual({ binary: 'agy', args: ['login', '--status'] });
    expect(calls.some((c) => c.args.join(' ') === 'auth list')).toBe(true);
  });

  it('returns unknown when the CLI throws', async () => {
    const runner: CliRunner = async () => {
      throw new Error('boom');
    };
    expect(await detectCliLogin('claude', runner)).toBe('unknown');
  });
});

describe('CliLoginService', () => {
  it('caches statuses and invalidates on demand', async () => {
    const runner = vi.fn<CliRunner>(async (binary) => {
      if (binary === 'claude') return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
      if (binary === 'codex') return { stdout: '', stderr: 'Not logged in', exitCode: 1 };
      if (binary === 'agy') return { stdout: '', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const service = new CliLoginService(60_000, runner);

    const first = await service.getStatuses();
    expect(first).toMatchObject({
      agy: 'logged-in',
      claude: 'logged-in',
      codex: 'logged-out',
      opencode: 'logged-out',
    });
    const callsAfterFirst = runner.mock.calls.length;
    expect(callsAfterFirst).toBe(4);

    await service.getStatuses();
    expect(runner.mock.calls.length).toBe(callsAfterFirst);

    service.invalidate();
    await service.getStatuses();
    expect(runner.mock.calls.length).toBe(callsAfterFirst * 2);
  });

  it('discards an in-flight probe that resolves after invalidate', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let call = 0;
    const runner = vi.fn<CliRunner>(async () => {
      call += 1;
      if (call <= 4) await gate;
      return { stdout: '', stderr: 'Not signed in', exitCode: 1 };
    });
    const service = new CliLoginService(60_000, runner);

    const stale = service.getStatuses();
    service.invalidate();
    const fresh = service.getStatuses();
    release();
    await Promise.all([stale, fresh]);

    const callsAfter = runner.mock.calls.length;
    expect(callsAfter).toBe(8);
    await service.getStatuses();
    expect(runner.mock.calls.length).toBe(callsAfter);
  });
});
