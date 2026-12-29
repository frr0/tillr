import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, CliLoginStatus } from '@tillr/shared';
import { resolveGrokBinary } from './adapters/grokAdapter.js';
import { resolveOpencodeBinary } from './adapters/opencodeAdapter.js';
import { spawnCommand } from './platform/spawnCommand.js';
import { killChild } from './platform/shell.js';

export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Set when the process could not run normally (e.g. `ENOENT`, `TIMEOUT`). */
  spawnError?: string;
}

export type CliRunner = (
  binary: string,
  args: string[],
  timeoutMs?: number,
  env?: Record<string, string | undefined>,
) => Promise<CliRunResult>;

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

function appendCapped(current: string, chunk: unknown): string {
  if (current.length >= MAX_OUTPUT_BYTES) return current;
  return (current + String(chunk)).slice(0, MAX_OUTPUT_BYTES);
}

/** Runs a CLI status command without ever reading credential files. */
export const defaultCliRunner: CliRunner = (binary, args, timeoutMs = DEFAULT_TIMEOUT_MS, env) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: CliRunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      // stdin is ignored so a probing command can never block on interactive input.
      child = spawnCommand(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...(env ?? process.env), FORCE_COLOR: '0' },
      });
    } catch (err) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: 1,
        spawnError: (err as { code?: string }).code ?? 'ERROR',
      });
      return;
    }

    timer = setTimeout(() => {
      killChild(child, 'SIGKILL');
      finish({ stdout, stderr, exitCode: 1, spawnError: 'TIMEOUT' });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendCapped(stderr, chunk);
    });
    child.on('error', (err) => {
      finish({
        stdout,
        stderr,
        exitCode: 1,
        spawnError: (err as { code?: string }).code ?? 'ERROR',
      });
    });
    child.on('close', (code, signal) => {
      finish({
        stdout,
        stderr,
        exitCode: code ?? 1,
        spawnError: signal ? 'SIGNAL' : undefined,
      });
    });
  });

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
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode !== 0) {
    return /no credentials|not logged in/i.test(text) ? 'logged-out' : 'unknown';
  }
  if (!result.stdout.trim()) return 'logged-out';
  const count = /(\d+)\s+credentials?\b/i.exec(result.stdout);
  if (count) return Number(count[1]) > 0 ? 'logged-in' : 'logged-out';
  if (/\bstored\b/i.test(result.stdout)) return 'logged-in';
  return 'unknown';
}

export function parseAgyLoginStatus(result: CliRunResult): CliLoginStatus {
  if (result.spawnError) return 'unknown';
  const text = `${result.stdout}\n${result.stderr}`;
  // Verified against agy: `--status` prints "Signed in as <email> ..." and exits 0;
  // it exits 1 with a sign-in message otherwise.
  if (result.exitCode === 0) {
    return /signed in|logged in/i.test(text) ? 'logged-in' : 'unknown';
  }
  if (result.exitCode === 1) {
    return /not signed in|not logged in|signed out|please (?:log|sign) in/i.test(text)
      ? 'logged-out'
      : 'unknown';
  }
  return 'unknown';
}

const COPILOT_TOKEN_ENV_VARS = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

/**
 * Copilot has no `login status` command: logged in when a token env var is set or
 * `~/.copilot/config.json` lists a logged-in user. Only the presence of the `loggedInUsers`
 * entries is checked; no credential value is read or returned.
 */
export function detectCopilotLogin(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): CliLoginStatus {
  if (COPILOT_TOKEN_ENV_VARS.some((name) => env[name]?.trim())) return 'logged-in';
  let text: string;
  try {
    text = fs.readFileSync(path.join(homeDir, '.copilot', 'config.json'), 'utf8');
  } catch {
    return 'logged-out';
  }
  return /"loggedInUsers"\s*:\s*\[\s*\{/.test(text) ? 'logged-in' : 'logged-out';
}

/**
 * Kimi has no `login status` command: logged in when `~/.kimi-code/credentials/` holds at least
 * one file or KIMI_API_KEY is set. Only file names are listed; no credential is read.
 */
export function detectKimiLogin(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): CliLoginStatus {
  if (env.KIMI_API_KEY?.trim()) return 'logged-in';
  try {
    const files = fs.readdirSync(path.join(homeDir, '.kimi-code', 'credentials'));
    return files.some((f) => f.endsWith('.json')) ? 'logged-in' : 'logged-out';
  } catch {
    return 'logged-out';
  }
}

/**
 * Grok has no `login status` command: logged in when `XAI_API_KEY` is set or `grok models` exits 0
 * with model output and no auth/login error. Credential files are never read.
 */
export async function detectGrokLogin(
  env: Record<string, string | undefined> = process.env,
  runner: CliRunner = defaultCliRunner,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): Promise<CliLoginStatus> {
  if (env.XAI_API_KEY?.trim()) return 'logged-in';
  const binary = resolveGrokBinary(env, homeDir, exists);
  try {
    const result = await runner(binary, ['models'], 5_000, env);
    if (result.spawnError === 'ENOENT') return 'logged-out';
    if (result.spawnError) return 'unknown';
    const text = `${result.stdout}\n${result.stderr}`;
    if (
      /not (?:logged|signed) in|please (?:log|sign) in|login required|auth(?:entication)? required|unauthorized|api key.*(?:missing|required|invalid)/i.test(
        text,
      )
    ) {
      return 'logged-out';
    }
    if (result.exitCode === 0) return result.stdout.trim() ? 'logged-in' : 'unknown';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Mistral Vibe has no `login status` command: logged in when `MISTRAL_API_KEY` is set or
 * `${VIBE_HOME || ~/.vibe}/.env` exists. File contents are never read.
 */
export function detectMistralLogin(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): CliLoginStatus {
  if (env.MISTRAL_API_KEY?.trim()) return 'logged-in';
  const vibeHome = env.VIBE_HOME?.trim() || path.join(homeDir, '.vibe');
  return exists(path.join(vibeHome, '.env')) ? 'logged-in' : 'logged-out';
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
      case 'copilot':
        return detectCopilotLogin();
      case 'kimi':
        return detectKimiLogin();
      case 'grok':
        return detectGrokLogin(process.env, runner);
      case 'mistral':
        return detectMistralLogin();
      case 'agy':
        return parseAgyLoginStatus(await runner('agy', ['login', '--status']));
    }
  } catch {
    return 'unknown';
  }
}

const CLI_AGENTS: readonly Exclude<AgentType, 'native'>[] = ['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral'];

export class CliLoginService {
  private cache: { value: Partial<Record<AgentType, CliLoginStatus>>; expiresAt: number } | null =
    null;
  private inflight: Promise<Partial<Record<AgentType, CliLoginStatus>>> | null = null;
  private generation = 0;

  constructor(
    private readonly ttlMs: number = 60_000,
    private readonly runner: CliRunner = defaultCliRunner,
  ) {}

  invalidate(): void {
    this.generation += 1;
    this.cache = null;
    this.inflight = null;
  }

  async getStatuses(): Promise<Partial<Record<AgentType, CliLoginStatus>>> {
    if (this.cache && Date.now() < this.cache.expiresAt) return this.cache.value;
    if (this.inflight) return this.inflight;

    const gen = this.generation;
    const inflight = Promise.all(
      CLI_AGENTS.map(async (agent) => [agent, await detectCliLogin(agent, this.runner)] as const),
    )
      .then((entries) => {
        const value: Partial<Record<AgentType, CliLoginStatus>> = {};
        for (const [agent, status] of entries) value[agent] = status;
        if (gen === this.generation) {
          this.cache = { value, expiresAt: Date.now() + this.ttlMs };
        }
        return value;
      })
      .finally(() => {
        if (gen === this.generation) this.inflight = null;
      });
    this.inflight = inflight;
    return inflight;
  }
}
