import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentType, CliLoginStatus } from '@shellgui/shared';
import { resolveOpencodeBinary } from './adapters/opencodeAdapter.js';

const execFileAsync = promisify(execFile);

export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Set when the process could not run normally (e.g. `ENOENT`, `TIMEOUT`). */
  spawnError?: string;
}

export type CliRunner = (binary: string, args: string[], timeoutMs?: number) => Promise<CliRunResult>;

const DEFAULT_TIMEOUT_MS = 8_000;

/** Runs a CLI status command without ever reading credential files. */
export const defaultCliRunner: CliRunner = async (binary, args, timeoutMs = DEFAULT_TIMEOUT_MS) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
  } catch (err) {
    const e = err as { code?: unknown; killed?: boolean; stdout?: unknown; stderr?: unknown };
    const code = e.code;
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      exitCode: typeof code === 'number' ? code : 1,
      spawnError: typeof code === 'string' ? code : e.killed ? 'TIMEOUT' : undefined,
    };
  }
};

export function parseClaudeAuthStatus(stdout: string): CliLoginStatus {
  try {
    const parsed = JSON.parse(stdout) as { loggedIn?: unknown };
    if (parsed.loggedIn === true) return 'logged-in';
    if (parsed.loggedIn === false) return 'logged-out';
  } catch {
    // Fall through to unknown.
  }
  return 'unknown';
}

export function parseCodexLoginStatus(result: CliRunResult): CliLoginStatus {
  if (result.spawnError) return 'unknown';
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode === 0) {
    return /not logged in|no .*credentials/i.test(text) ? 'logged-out' : 'logged-in';
  }
  if (/not logged in|please log in|login required/i.test(text)) return 'logged-out';
  return 'unknown';
}

export function parseOpencodeAuthList(result: CliRunResult): CliLoginStatus {
  if (result.spawnError) return 'unknown';
  if (result.exitCode !== 0) {
    return /no credentials|not logged in/i.test(`${result.stdout}\n${result.stderr}`)
      ? 'logged-out'
      : 'unknown';
  }
  return result.stdout.trim() ? 'logged-in' : 'logged-out';
}

export function parseAgyLoginStatus(result: CliRunResult): CliLoginStatus {
  if (result.spawnError) return 'unknown';
  if (result.exitCode === 0) return 'logged-in';
  if (result.exitCode === 1) return 'logged-out';
  return 'unknown';
}

export async function detectCliLogin(
  agent: Exclude<AgentType, 'native'>,
  runner: CliRunner = defaultCliRunner,
): Promise<CliLoginStatus> {
  try {
    switch (agent) {
      case 'claude': {
        const result = await runner('claude', ['auth', 'status']);
        if (result.spawnError) return 'unknown';
        return parseClaudeAuthStatus(result.stdout);
      }
      case 'codex':
        return parseCodexLoginStatus(await runner('codex', ['login', 'status']));
      case 'opencode':
        return parseOpencodeAuthList(await runner(resolveOpencodeBinary(), ['auth', 'list']));
      case 'agy':
        return parseAgyLoginStatus(await runner('agy', ['login', '--status']));
    }
  } catch {
    return 'unknown';
  }
}

const CLI_AGENTS: readonly Exclude<AgentType, 'native'>[] = ['agy', 'claude', 'opencode', 'codex'];

export class CliLoginService {
  private cache: { value: Partial<Record<AgentType, CliLoginStatus>>; expiresAt: number } | null =
    null;
  private inflight: Promise<Partial<Record<AgentType, CliLoginStatus>>> | null = null;

  constructor(
    private readonly ttlMs: number = 60_000,
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  async getStatuses(): Promise<Partial<Record<AgentType, CliLoginStatus>>> {
    if (this.cache && Date.now() < this.cache.expiresAt) return this.cache.value;
    if (this.inflight) return this.inflight;

    this.inflight = Promise.all(
      CLI_AGENTS.map(async (agent) => [agent, await detectCliLogin(agent, this.runner)] as const),
    )
      .then((entries) => {
        const value: Partial<Record<AgentType, CliLoginStatus>> = {};
        for (const [agent, status] of entries) value[agent] = status;
        this.cache = { value, expiresAt: Date.now() + this.ttlMs };
        return value;
      })
      .finally(() => {
        this.inflight = null;
      });

    return this.inflight;
  }
}
