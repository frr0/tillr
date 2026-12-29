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
      parseOpencodeAuthList({
        stdout: [
          '┌ Credentials ~/.local/share/opencode/auth.json',
          '│ Claude Agent    Claude Agent    stored',
          '│ GitHub Copilot  GitHub Copilot  stored',
          '└ 2 credentials',
          '',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      }),
    ).toBe('logged-in');
    expect(
      parseOpencodeAuthList({
        stdout: '┌ Credentials ~/.local/share/opencode/auth.json\n└ 0 credentials\n',
        stderr: '',
        exitCode: 0,
      }),
    ).toBe('logged-out');
    expect(
      parseOpencodeAuthList({ stdout: 'OpenAI  OpenAI  stored\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
    expect(
      parseOpencodeAuthList({ stdout: '1 credential\n', stderr: '', exitCode: 0 }),
    ).toBe('logged-in');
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
      parseAgyLoginStatus({
        stdout: 'Signed in as user@example.com (Google OAuth).\n',
        stderr: '',
        exitCode: 0,
      }),
    ).toBe('logged-in');
    expect(parseAgyLoginStatus({ stdout: '', stderr: '', exitCode: 0 })).toBe('unknown');
    expect(
      parseAgyLoginStatus({ stdout: '', stderr: 'Not signed in\n', exitCode: 1 }),
    ).toBe('logged-out');
    expect(
      parseAgyLoginStatus({
        stdout: '',
        stderr: "error: unknown option '--status'\nUsage: agy login [flags]\n",
        exitCode: 1,
      }),
    ).toBe('unknown');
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
      if (binary === 'agy') return { stdout: 'Signed in as user@example.com\n', stderr: '', exitCode: 0 };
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
      if (binary === 'agy') return { stdout: 'Signed in as user@example.com\n', stderr: '', exitCode: 0 };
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
    expect(callsAfterFirst).toBe(5);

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
    const runner = vi.fn<CliRunner>(async (binary) => {
      call += 1;
      const isStale = call <= 5;
      if (isStale) await gate;
      if (binary === 'claude') {
        return { stdout: `{"loggedIn":${isStale ? 'false' : 'true'}}`, stderr: '', exitCode: 0 };
      }
      if (binary === 'agy' && !isStale) {
        return { stdout: 'Signed in as user@example.com\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: 'Not signed in', exitCode: 1 };
    });
    const service = new CliLoginService(60_000, runner);

    const stale = service.getStatuses();
    service.invalidate();
    const fresh = service.getStatuses();
    release();
    const [staleResult, freshResult] = await Promise.all([stale, fresh]);
    expect(staleResult.claude).toBe('logged-out');
    expect(freshResult.claude).toBe('logged-in');
    expect(freshResult.agy).toBe('logged-in');

    const callsAfter = runner.mock.calls.length;
    expect(callsAfter).toBe(10);
    const cached = await service.getStatuses();
    expect(cached.claude).toBe('logged-in');
    expect(cached.agy).toBe('logged-in');
    expect(runner.mock.calls.length).toBe(callsAfter);
  });
});

describe('copilot login detection', () => {
  it('uses token env vars, then ~/.copilot/config.json loggedInUsers', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { detectCopilotLogin } = await import('../src/cliLogin.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-login-'));
    try {
      expect(detectCopilotLogin({}, home)).toBe('logged-out');
      expect(detectCopilotLogin({ GH_TOKEN: 'x' }, home)).toBe('logged-in');
      fs.mkdirSync(path.join(home, '.copilot'));
      const file = path.join(home, '.copilot', 'config.json');
      fs.writeFileSync(file, '// c\n{ "loggedInUsers": [] }');
      expect(detectCopilotLogin({}, home)).toBe('logged-out');
      fs.writeFileSync(file, '// c\n{ "loggedInUsers": [ { "host": "h", "login": "u" } ] }');
      expect(detectCopilotLogin({}, home)).toBe('logged-in');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('mistral login detection', () => {
  it('checks MISTRAL_API_KEY or existence of ${VIBE_HOME || ~/.vibe}/.env without reading contents', async () => {
    const path = await import('node:path');
    const { detectMistralLogin } = await import('../src/cliLogin.js');
    const checked: string[] = [];
    const fakeExists = (target: string) => {
      checked.push(target);
      return target === path.join('/custom-vibe', '.env') || target === path.join('/fake-home', '.vibe', '.env');
    };
    expect(detectMistralLogin({ MISTRAL_API_KEY: 'sk-mistral' }, '/empty-home', fakeExists)).toBe('logged-in');
    expect(checked).toHaveLength(0);
    expect(detectMistralLogin({ MISTRAL_API_KEY: '   ' }, '/empty-home', fakeExists)).toBe('logged-out');
    expect(detectMistralLogin({ VIBE_HOME: '/custom-vibe' }, '/empty-home', fakeExists)).toBe('logged-in');
    expect(detectMistralLogin({}, '/fake-home', fakeExists)).toBe('logged-in');
    expect(detectMistralLogin({}, '/empty-home', fakeExists)).toBe('logged-out');
  });
});
