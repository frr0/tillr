import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { OrchItemOutcome, OrchRunItem, OrchRunOutcome, QuotaBucketId } from '@tillr/shared';
import { tillrConfigDir } from '../legacy.js';
import { isNodeSea } from '../sea.js';
import {
  type ActiveOrchRunRecord,
  MAX_SHELL_OUTPUT_BYTES,
  truncateShellOutput,
} from './store.js';

export const ORCH_BINARY_NOT_FOUND_ERROR =
  'orch binary not found in PATH. Install orch before scheduling orchestrator runs.';
export const ORCH_CONFIG_PATH = '.agents/orchestrator.toml';
export const ORCH_START_TIMEOUT_MS = 30_000;
export const ORCH_LOCK_MESSAGE_RE = /another orch run is active/i;
export const SAFE_SYSTEMD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'TILLR_ORCH_BIN',
] as const;
const GIT_TIMEOUT_MS = 15_000;
const SYSTEMD_START_TIMEOUT_MS = 5_000;
const TRUNCATION_PREFIX = '... [output truncated]\n';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

export interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => Promise<GitExecResult>;

export type OrchConfigCheckResult =
  | { ok: true; branch: string; configText: string }
  | { ok: false; error: string };

export type OrchWorkerEngine = 'claude' | 'agy';

export interface OrchWorkerRole {
  engine: OrchWorkerEngine;
  model: string;
}

export type OrchWorkerConfigResult =
  | { ok: true; branch: string; engine: OrchWorkerEngine; model: string; bucket: QuotaBucketId }
  | { ok: false; error: string };

export interface OrchRunnerSpec {
  binary: string;
  args: string[];
  cwd: string;
  outputPath: string;
  exitPath: string;
  pidPath: string;
  launchMode?: 'systemd' | 'direct';
}

export interface OrchPidFile {
  wrapperPid: number;
  childPid: number | null;
  startedAt: string;
  launchMode?: 'systemd' | 'direct';
}

export interface OrchExitFile {
  exitCode: number | null;
  signal: string | null;
  error?: string;
  finishedAt: string;
}

export interface ParsedOrchOutcome {
  runStatus: 'completed' | 'failed';
  orchOutcome: OrchRunOutcome;
  orchItems: OrchRunItem[];
  error?: string;
}

export type OrchPollResult =
  | { done: false }
  | {
      done: true;
      runStatus: 'completed' | 'failed';
      orchOutcome: OrchRunOutcome;
      orchItems: OrchRunItem[];
      exitCode: number | null;
      output: string;
      error?: string;
    };

export interface SpawnDetachedOrchOptions {
  runId: string;
  jobId: string;
  binary: string;
  cwd: string;
  maxIssues: number;
  stateRoot?: string;
  useSystemdRun?: boolean;
  runnerCommand?: (specPath: string) => string[];
  startedAt?: string;
  existingRunDirs?: string[];
  previousStatus?: ActiveOrchRunRecord['previousStatus'];
  triggeredBySchedule?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type SystemdUnitState = 'active' | 'inactive' | 'unknown';

export interface TrySpawnSystemdOptions {
  spawnFn?: typeof spawn;
  isUnitActiveFn?: (unitName: string) => Promise<SystemdUnitState>;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  pidPath?: string;
  exitPath?: string;
}

export function buildSystemdRunArgs(
  unitName: string,
  cwd: string,
  runnerCmd: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = [
    '--user',
    '--quiet',
    '--collect',
    `--unit=${unitName}`,
    `--working-directory=${cwd}`,
  ];
  for (const key of SAFE_SYSTEMD_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      args.push(`--setenv=${key}=${val}`);
    }
  }
  args.push('--', ...runnerCmd);
  return args;
}

export function sanitizeOrchRunId(runId: string): string {
  return runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'run';
}

export function prepareOrchRunRecord(options: {
  runId: string;
  jobId: string;
  cwd: string;
  maxIssues: number;
  stateRoot?: string;
  useSystemdRun?: boolean;
  startedAt?: string;
  existingRunDirs?: string[];
  previousStatus?: ActiveOrchRunRecord['previousStatus'];
  triggeredBySchedule?: boolean;
  quotaPaced?: boolean;
  selectedBucket?: QuotaBucketId;
}): ActiveOrchRunRecord {
  const stateRoot = options.stateRoot ?? defaultOrchStateRoot();
  const safeRunId = sanitizeOrchRunId(options.runId);
  const stateDir = path.join(stateRoot, safeRunId);
  const startedAt = options.startedAt ?? new Date().toISOString();
  const existingRunDirs = options.existingRunDirs ?? listOrchRunDirs(options.cwd);
  const shouldUseSystemd = options.useSystemdRun ?? process.platform === 'linux';
  const unitName = shouldUseSystemd ? `tillr-orch-${safeRunId}` : undefined;

  return {
    runId: options.runId,
    jobId: options.jobId,
    cwd: options.cwd,
    maxIssues: options.maxIssues,
    stateDir,
    startedAt,
    existingRunDirs,
    ...(unitName ? { unitName } : {}),
    ...(options.previousStatus !== undefined ? { previousStatus: options.previousStatus } : {}),
    ...(options.triggeredBySchedule !== undefined
      ? { triggeredBySchedule: options.triggeredBySchedule }
      : {}),
    ...(options.quotaPaced !== undefined ? { quotaPaced: options.quotaPaced } : {}),
    ...(options.selectedBucket !== undefined ? { selectedBucket: options.selectedBucket } : {}),
  };
}

export function defaultOrchStateRoot(): string {
  return path.join(tillrConfigDir(), 'orch-runs');
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveOrchBinary(options?: { binary?: string; pathEnv?: string }): string {
  const candidate = (options?.binary ?? process.env.TILLR_ORCH_BIN ?? 'orch').trim();
  if (!candidate) {
    throw new Error(ORCH_BINARY_NOT_FOUND_ERROR);
  }
  if (candidate.includes('/') || candidate.includes('\\') || candidate.includes(path.sep)) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
    throw new Error(ORCH_BINARY_NOT_FOUND_ERROR);
  }
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? '';
  const entries = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of entries) {
    const full = path.join(dir, candidate);
    if (isExecutableFile(full)) {
      return full;
    }
  }
  throw new Error(ORCH_BINARY_NOT_FOUND_ERROR);
}

export function defaultGitRunner(args: string[], cwd: string): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const code = (err as NodeJS.ErrnoException & { code?: number | string }).code;
        resolve({
          exitCode: typeof code === 'number' ? code : 1,
          stdout: stdout ?? '',
          stderr: stderr || err.message,
        });
      },
    );
  });
}

async function resolveOriginDefaultBranch(cwd: string, gitRunner: GitRunner): Promise<string | null> {
  const sym = await gitRunner(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], cwd);
  if (sym.exitCode === 0) {
    const ref = sym.stdout.trim();
    const prefix = 'refs/remotes/origin/';
    const branch = ref.startsWith(prefix) ? ref.slice(prefix.length) : '';
    if (branch && !branch.startsWith('-')) {
      return branch;
    }
  }

  for (const candidate of ['main', 'master']) {
    const verify = await gitRunner(['rev-parse', '--verify', `refs/remotes/origin/${candidate}`], cwd);
    if (verify.exitCode === 0) {
      return candidate;
    }
  }

  for (const candidate of ['main', 'master']) {
    const remote = await gitRunner(['ls-remote', '--heads', 'origin', candidate], cwd);
    if (remote.exitCode === 0 && remote.stdout.trim()) {
      return candidate;
    }
  }

  return null;
}

export async function checkOrchRepoConfig(
  cwd: string,
  options?: { gitRunner?: GitRunner },
): Promise<OrchConfigCheckResult> {
  const gitRunner = options?.gitRunner ?? defaultGitRunner;
  const branch = await resolveOriginDefaultBranch(cwd, gitRunner);
  if (!branch) {
    return {
      ok: false,
      error: `Cannot determine origin default branch for ${cwd}. Ensure it is a git repository with an "origin" remote.`,
    };
  }

  const refSpec = `origin/${branch}:${ORCH_CONFIG_PATH}`;
  let show = await gitRunner(['show', refSpec], cwd);
  if (show.exitCode !== 0) {
    await gitRunner(['fetch', '--quiet', 'origin', branch], cwd);
    show = await gitRunner(['show', refSpec], cwd);
  }
  if (show.exitCode !== 0) {
    return {
      ok: false,
      error: `${ORCH_CONFIG_PATH} not found on origin/${branch}. Add and merge it to the default branch (orch reads config from origin, not the working tree).`,
    };
  }

  return { ok: true, branch, configText: show.stdout };
}

function skipTomlHorizontalWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return i;
}

function skipTomlToLineEnd(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && text[i] !== '\n') i++;
  return i < text.length ? i + 1 : i;
}

function readTomlBasicString(
  text: string,
  pos: number,
  multiline: boolean,
): { value: string; next: number } {
  let i = pos + (multiline ? 3 : 1);
  if (multiline) {
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
  }
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (multiline && text.startsWith('"""', i)) {
      let quoteCount = 0;
      while (text[i + quoteCount] === '"') quoteCount++;
      // Up to 2 trailing quotes before closing delimiter belong to the string content.
      const closing = Math.min(quoteCount, 3);
      const extra = quoteCount - closing;
      if (extra > 0) {
        out += '"'.repeat(extra);
      }
      return { value: out, next: i + quoteCount };
    }
    if (!multiline && (ch === '"' || ch === '\n' || ch === '\r')) {
      return { value: out, next: ch === '"' ? i + 1 : i };
    }
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (multiline && (next === '\n' || next === '\r' || next === ' ' || next === '\t')) {
        let j = i + 1;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r' || text[j] === '\n')) {
          j++;
        }
        i = j;
        continue;
      }
      switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case 'u': {
          const hex = text.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i += 6;
            continue;
          }
          out += next;
          break;
        }
        case 'U': {
          const hex = text.slice(i + 2, i + 10);
          if (/^[0-9a-fA-F]{8}$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i += 10;
            continue;
          }
          out += next;
          break;
        }
        default: out += next; break;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { value: out, next: i };
}

function readTomlLiteralString(
  text: string,
  pos: number,
  multiline: boolean,
): { value: string; next: number } {
  let i = pos + (multiline ? 3 : 1);
  if (multiline) {
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
  }
  let out = '';
  while (i < text.length) {
    if (multiline && text.startsWith("'''", i)) {
      let quoteCount = 0;
      while (text[i + quoteCount] === "'") quoteCount++;
      const closing = Math.min(quoteCount, 3);
      const extra = quoteCount - closing;
      if (extra > 0) {
        out += "'".repeat(extra);
      }
      return { value: out, next: i + quoteCount };
    }
    if (!multiline && (text[i] === "'" || text[i] === '\n' || text[i] === '\r')) {
      return { value: out, next: text[i] === "'" ? i + 1 : i };
    }
    out += text[i];
    i += 1;
  }
  return { value: out, next: i };
}

function readTomlKeyPath(
  text: string,
  pos: number,
  stopChars: string,
): { parts: string[]; next: number } | null {
  const parts: string[] = [];
  let i = skipTomlHorizontalWs(text, pos);
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const str = readTomlBasicString(text, i, false);
      parts.push(str.value);
      i = str.next;
    } else if (ch === "'") {
      const str = readTomlLiteralString(text, i, false);
      parts.push(str.value);
      i = str.next;
    } else {
      const start = i;
      while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++;
      if (i === start) return null;
      parts.push(text.slice(start, i));
    }
    i = skipTomlHorizontalWs(text, i);
    if (text[i] === '.') {
      i = skipTomlHorizontalWs(text, i + 1);
      continue;
    }
    if (i >= text.length || stopChars.includes(text[i])) {
      return { parts, next: i };
    }
    return null;
  }
  return parts.length > 0 ? { parts, next: i } : null;
}

function consumeTomlValue(
  text: string,
  pos: number,
): { stringValue?: string; inlineTable?: Record<string, string>; next: number } {
  let i = skipTomlHorizontalWs(text, pos);
  if (i >= text.length) return { next: i };

  if (text.startsWith('"""', i)) {
    const res = readTomlBasicString(text, i, true);
    return { stringValue: res.value, next: res.next };
  }
  if (text.startsWith("'''", i)) {
    const res = readTomlLiteralString(text, i, true);
    return { stringValue: res.value, next: res.next };
  }
  if (text[i] === '"') {
    const res = readTomlBasicString(text, i, false);
    return { stringValue: res.value, next: res.next };
  }
  if (text[i] === "'") {
    const res = readTomlLiteralString(text, i, false);
    return { stringValue: res.value, next: res.next };
  }
  if (text[i] === '{') {
    const table: Record<string, string> = {};
    i += 1;
    while (i < text.length) {
      i = skipTomlHorizontalWs(text, i);
      if (text[i] === '\n' || text[i] === '\r') {
        i += 1;
        continue;
      }
      if (text[i] === '#') {
        i = skipTomlToLineEnd(text, i);
        continue;
      }
      if (text[i] === '}') {
        return { inlineTable: table, next: i + 1 };
      }
      const keyRes = readTomlKeyPath(text, i, '=');
      if (!keyRes || text[keyRes.next] !== '=') {
        while (i < text.length && text[i] !== '}' && text[i] !== '\n') i++;
        return { inlineTable: table, next: text[i] === '}' ? i + 1 : i };
      }
      const valRes = consumeTomlValue(text, keyRes.next + 1);
      const prefix = keyRes.parts.join('.');
      if (valRes.stringValue !== undefined) {
        table[prefix] = valRes.stringValue;
      } else if (valRes.inlineTable) {
        for (const [subKey, subVal] of Object.entries(valRes.inlineTable)) {
          table[`${prefix}.${subKey}`] = subVal;
        }
      }
      i = skipTomlHorizontalWs(text, valRes.next);
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (text[i] === '}') {
        return { inlineTable: table, next: i + 1 };
      }
      if (text[i] === '\n' || text[i] === '\r') {
        i += 1;
        continue;
      }
      if (text[i] === '#') {
        i = skipTomlToLineEnd(text, i);
        continue;
      }
      return { inlineTable: table, next: i };
    }
    return { inlineTable: table, next: i };
  }
  if (text[i] === '[') {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (text.startsWith('"""', i)) {
        i = readTomlBasicString(text, i, true).next;
        continue;
      }
      if (text.startsWith("'''", i)) {
        i = readTomlLiteralString(text, i, true).next;
        continue;
      }
      if (ch === '"') {
        i = readTomlBasicString(text, i, false).next;
        continue;
      }
      if (ch === "'") {
        i = readTomlLiteralString(text, i, false).next;
        continue;
      }
      if (ch === '#') {
        i = skipTomlToLineEnd(text, i);
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) return { next: i + 1 };
      }
      i += 1;
    }
    return { next: i };
  }

  while (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '#' && text[i] !== ',' && text[i] !== '}') {
    i += 1;
  }
  return { next: i };
}

export function parseOrchWorkerRole(tomlText: string): OrchWorkerRole {
  let currentSection: string[] = [];
  let rawEngine: string | undefined;
  let rawModel: string | undefined;
  let i = 0;

  while (i < tomlText.length) {
    i = skipTomlHorizontalWs(tomlText, i);
    if (i >= tomlText.length) break;
    const ch = tomlText[i];
    if (ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      i = skipTomlToLineEnd(tomlText, i);
      continue;
    }
    if (ch === '[') {
      const isArrayTable = tomlText[i + 1] === '[';
      const start = i + (isArrayTable ? 2 : 1);
      const keyRes = readTomlKeyPath(tomlText, start, ']');
      if (keyRes && tomlText[keyRes.next] === ']' && (!isArrayTable || tomlText[keyRes.next + 1] === ']')) {
        currentSection = keyRes.parts;
      }
      i = skipTomlToLineEnd(tomlText, i);
      continue;
    }

    const keyRes = readTomlKeyPath(tomlText, i, '=');
    if (!keyRes || tomlText[keyRes.next] !== '=') {
      i = skipTomlToLineEnd(tomlText, i);
      continue;
    }
    const valRes = consumeTomlValue(tomlText, keyRes.next + 1);
    const keyPath = keyRes.parts;

    if (currentSection.length === 2 && currentSection[0] === 'roles' && currentSection[1] === 'worker') {
      if (keyPath.length === 1 && keyPath[0] === 'engine' && valRes.stringValue !== undefined) {
        rawEngine = valRes.stringValue.trim();
      } else if (keyPath.length === 1 && keyPath[0] === 'model' && valRes.stringValue !== undefined) {
        rawModel = valRes.stringValue.trim();
      }
    } else if (currentSection.length === 1 && currentSection[0] === 'roles') {
      if (keyPath.length === 1 && keyPath[0] === 'worker' && valRes.inlineTable) {
        if (valRes.inlineTable.engine !== undefined) {
          rawEngine = valRes.inlineTable.engine.trim();
        }
        if (valRes.inlineTable.model !== undefined) {
          rawModel = valRes.inlineTable.model.trim();
        }
      } else if (keyPath.length === 2 && keyPath[0] === 'worker') {
        if (keyPath[1] === 'engine' && valRes.stringValue !== undefined) {
          rawEngine = valRes.stringValue.trim();
        } else if (keyPath[1] === 'model' && valRes.stringValue !== undefined) {
          rawModel = valRes.stringValue.trim();
        }
      }
    } else if (currentSection.length === 0) {
      if (keyPath.length === 1 && keyPath[0] === 'roles' && valRes.inlineTable) {
        if (valRes.inlineTable['worker.engine'] !== undefined) {
          rawEngine = valRes.inlineTable['worker.engine'].trim();
        }
        if (valRes.inlineTable['worker.model'] !== undefined) {
          rawModel = valRes.inlineTable['worker.model'].trim();
        }
      } else if (keyPath.length === 2 && keyPath[0] === 'roles' && keyPath[1] === 'worker' && valRes.inlineTable) {
        if (valRes.inlineTable.engine !== undefined) {
          rawEngine = valRes.inlineTable.engine.trim();
        }
        if (valRes.inlineTable.model !== undefined) {
          rawModel = valRes.inlineTable.model.trim();
        }
      } else if (keyPath.length === 3 && keyPath[0] === 'roles' && keyPath[1] === 'worker') {
        if (keyPath[2] === 'engine' && valRes.stringValue !== undefined) {
          rawEngine = valRes.stringValue.trim();
        } else if (keyPath[2] === 'model' && valRes.stringValue !== undefined) {
          rawModel = valRes.stringValue.trim();
        }
      }
    }

    i = skipTomlToLineEnd(tomlText, valRes.next);
  }

  let engine: OrchWorkerEngine = 'claude';
  if (rawEngine !== undefined) {
    if (rawEngine !== 'claude' && rawEngine !== 'agy') {
      throw new Error(
        `Unsupported orch worker engine "${rawEngine}" in ${ORCH_CONFIG_PATH} (expected "claude" or "agy").`,
      );
    }
    engine = rawEngine;
  }

  const model = rawModel && rawModel.length > 0 ? rawModel : 'sonnet';
  return { engine, model };
}

export function orchWorkerRoleToQuotaBucket(role: OrchWorkerRole): QuotaBucketId {
  if (role.engine === 'claude') {
    return 'claude';
  }
  return role.model.toLowerCase().startsWith('claude') ? 'agy:claude' : 'agy:gemini';
}

export async function resolveOrchWorkerConfig(
  cwd: string,
  options?: { gitRunner?: GitRunner },
): Promise<OrchWorkerConfigResult> {
  const check = await checkOrchRepoConfig(cwd, options);
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  let role: OrchWorkerRole;
  try {
    role = parseOrchWorkerRole(check.configText);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  return {
    ok: true,
    branch: check.branch,
    engine: role.engine,
    model: role.model,
    bucket: orchWorkerRoleToQuotaBucket(role),
  };
}

const SAFE_GH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function parseGitHubRepoFromRemote(remoteUrl: string): GitHubRepoRef | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let pathPart: string | null = null;
  const httpsMatch = /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch) {
    pathPart = `${httpsMatch[1]}/${httpsMatch[2]}`;
  } else {
    const scpMatch = /^(?:git@)?github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
    if (scpMatch) {
      pathPart = `${scpMatch[1]}/${scpMatch[2]}`;
    } else {
      const sshMatch = /^ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
      if (sshMatch) {
        pathPart = `${sshMatch[1]}/${sshMatch[2]}`;
      }
    }
  }

  if (!pathPart) return null;
  const [owner, repo] = pathPart.split('/');
  if (!owner || !repo || !SAFE_GH_SEGMENT_RE.test(owner) || !SAFE_GH_SEGMENT_RE.test(repo)) {
    return null;
  }
  return { owner, repo };
}

export async function getGitHubRepoForCwd(
  cwd: string,
  gitRunner: GitRunner = defaultGitRunner,
): Promise<GitHubRepoRef | null> {
  const res = await gitRunner(['remote', 'get-url', 'origin'], cwd);
  if (res.exitCode !== 0) return null;
  return parseGitHubRepoFromRemote(res.stdout);
}

/** GitHub repos behind any remote of the checkout: forks keep the issues on `upstream`. */
export async function listGitHubReposForCwd(
  cwd: string,
  gitRunner: GitRunner = defaultGitRunner,
): Promise<GitHubRepoRef[]> {
  const res = await gitRunner(['remote', '-v'], cwd);
  if (res.exitCode !== 0) return [];
  const repos = new Map<string, GitHubRepoRef>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const url = line.split(/\s+/)[1];
    const ref = url ? parseGitHubRepoFromRemote(url) : null;
    if (ref) repos.set(`${ref.owner}/${ref.repo}`.toLowerCase(), ref);
  }
  return [...repos.values()];
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return undefined;
}

function lastNonEmptyLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return undefined;
}

function mapSummaryEntry(
  raw: unknown,
  githubRepo?: GitHubRepoRef | null,
): OrchRunItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const issueNumber = asPositiveInt(entry.issue) ?? asPositiveInt(entry.issueNumber) ?? 0;
  const prNumber = asPositiveInt(entry.pr) ?? asPositiveInt(entry.prNumber);
  const rawOutcome = asNonEmptyString(entry.outcome);
  const verdict = asNonEmptyString(entry.verdict);
  const merge = asNonEmptyString(entry.merge);
  const why = asNonEmptyString(entry.why);
  const reasonField = asNonEmptyString(entry.reason);

  let outcome: OrchItemOutcome;
  let reason: string | undefined;

  if (rawOutcome === 'pr') {
    if (verdict === 'pass' && merge === 'now') {
      outcome = 'merged';
    } else if (verdict === 'pass' && merge === 'auto') {
      outcome = 'auto_merge';
    } else if (verdict === 'pass' && merge === 'human') {
      outcome = 'needs_human';
      reason = why ?? reasonField;
    } else if (verdict === 'needs-human') {
      outcome = 'needs_human';
      reason = why ?? reasonField;
    } else if (verdict === 'parked') {
      outcome = 'parked';
      reason = reasonField ?? why;
    } else if (verdict === 'ci-timeout') {
      outcome = 'ci_timeout';
      reason = reasonField ?? why;
    } else if (verdict === 'review-error') {
      outcome = 'review_error';
      reason = reasonField ?? why;
    } else {
      outcome = 'needs_human';
      reason = why ?? reasonField;
    }
  } else if (rawOutcome === 'parked') {
    outcome = 'parked';
    reason = reasonField ?? why;
  } else if (rawOutcome === 'error') {
    outcome = 'error';
    reason = reasonField ?? why;
  } else {
    outcome = 'error';
    reason = reasonField ?? why ?? (rawOutcome ? `Unknown orch outcome: ${rawOutcome}` : undefined);
  }

  return {
    issueNumber,
    ...(githubRepo && issueNumber > 0
      ? { issueUrl: `https://github.com/${githubRepo.owner}/${githubRepo.repo}/issues/${issueNumber}` }
      : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(githubRepo && prNumber !== undefined
      ? { prUrl: `https://github.com/${githubRepo.owner}/${githubRepo.repo}/pull/${prNumber}` }
      : {}),
    outcome,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function formatExitFallbackError(exitCode: number | null, signal: string | null): string {
  if (exitCode !== null && exitCode !== 0) {
    return `orch exited with code ${exitCode}`;
  }
  if (signal) {
    return `orch terminated by signal ${signal}`;
  }
  return 'orch run failed';
}

export function parseOrchRunOutcome(input: {
  exitCode: number | null;
  signal: string | null;
  summaryJson: unknown | null;
  output: string;
  spawnError?: string;
  githubRepo?: GitHubRepoRef | null;
}): ParsedOrchOutcome {
  const { exitCode, signal, summaryJson, output, spawnError, githubRepo } = input;

  if (spawnError) {
    return {
      runStatus: 'failed',
      orchOutcome: 'error',
      orchItems: [],
      error: spawnError,
    };
  }

  if (exitCode === 2 && ORCH_LOCK_MESSAGE_RE.test(output)) {
    return {
      runStatus: 'completed',
      orchOutcome: 'deferred_locked',
      orchItems: [],
    };
  }

  if (exitCode === 0 && summaryJson === null) {
    return {
      runStatus: 'completed',
      orchOutcome: 'no_ready_issues',
      orchItems: [],
    };
  }

  if (Array.isArray(summaryJson)) {
    if (summaryJson.length === 0 && exitCode === 0) {
      return {
        runStatus: 'completed',
        orchOutcome: 'no_ready_issues',
        orchItems: [],
      };
    }

    const orchItems = summaryJson
      .map((entry) => mapSummaryEntry(entry, githubRepo))
      .filter((item): item is OrchRunItem => item !== null);

    let orchOutcome: OrchRunOutcome;
    if (orchItems.length === 0) {
      orchOutcome = 'error';
    } else if (orchItems.length === 1) {
      orchOutcome = orchItems[0].outcome;
    } else {
      const first = orchItems[0].outcome;
      orchOutcome = orchItems.every((item) => item.outcome === first) ? first : 'mixed';
    }

    const allHardErrors =
      orchItems.length > 0 &&
      orchItems.every((item) => item.outcome === 'error' || item.outcome === 'review_error');
    const failed = exitCode !== 0 || allHardErrors;

    if (!failed) {
      return {
        runStatus: 'completed',
        orchOutcome,
        orchItems,
      };
    }

    const itemError = orchItems.find(
      (item) => (item.outcome === 'error' || item.outcome === 'review_error') && item.reason,
    )?.reason;
    const tailLine = lastNonEmptyLine(output);
    const fallbackError = formatExitFallbackError(exitCode, signal);
    return {
      runStatus: 'failed',
      orchOutcome,
      orchItems,
      error: itemError ?? (tailLine ? `${fallbackError}: ${tailLine}` : fallbackError),
    };
  }

  const tailLine = lastNonEmptyLine(output);
  const baseError = formatExitFallbackError(exitCode, signal);
  return {
    runStatus: 'failed',
    orchOutcome: 'error',
    orchItems: [],
    error: tailLine ? `${baseError}: ${tailLine}` : baseError,
  };
}

export function listOrchRunDirs(cwd: string): string[] {
  const runsDir = path.join(cwd, '.runs');
  try {
    return fs
      .readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith('-run'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function findNewOrchSummary(
  cwd: string,
  existingRunDirs: string[],
  startedAtIso: string,
): unknown | null {
  const runsDir = path.join(cwd, '.runs');
  const existing = new Set(existingRunDirs);
  const startedAtMs = Date.parse(startedAtIso);
  const hasStartBound = Number.isFinite(startedAtMs);

  let entries: Array<{ name: string; mtimeMs: number }> = [];
  try {
    for (const dirent of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !dirent.name.endsWith('-run')) continue;
      if (existing.has(dirent.name)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(path.join(runsDir, dirent.name)).mtimeMs;
      } catch {
        continue;
      }
      if (hasStartBound && mtimeMs < startedAtMs - 5_000) {
        continue;
      }
      entries.push({ name: dirent.name, mtimeMs });
    }
  } catch {
    return null;
  }

  if (entries.length === 0) return null;

  // Sort candidates within the run window newest-first by mtime (name tiebreak).
  entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });

  for (const entry of entries) {
    const summaryPath = path.join(runsDir, entry.name, 'summary.json');
    try {
      const raw = fs.readFileSync(summaryPath, 'utf8');
      return JSON.parse(raw) as unknown;
    } catch {
      // Try next candidate directory.
    }
  }
  return null;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function readTailFile(filePath: string, maxBytes: number = MAX_SHELL_OUTPUT_BYTES): string {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return '';
    if (stat.size <= maxBytes) {
      return truncateShellOutput(fs.readFileSync(filePath, 'utf8'), maxBytes);
    }
    const prefixBuf = Buffer.from(TRUNCATION_PREFIX, 'utf8');
    const readLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
    const slice = buf.subarray(0, bytesRead);
    const keepBytes = Math.max(0, maxBytes - prefixBuf.length);
    let start = Math.max(0, slice.length - keepBytes);
    while (start < slice.length && (slice[start] & 0xc0) === 0x80) {
      start++;
    }
    return TRUNCATION_PREFIX + slice.subarray(start).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export async function runOrchRunnerCli(specPath?: string): Promise<number> {
  if (!specPath) {
    process.stderr.write('Missing orch runner spec path\n');
    return 1;
  }

  let spec: OrchRunnerSpec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as OrchRunnerSpec;
  } catch (err) {
    process.stderr.write(`Failed to read orch runner spec: ${(err as Error).message}\n`);
    return 1;
  }

  const startedAt = new Date().toISOString();
  let outFd: number;
  try {
    fs.mkdirSync(path.dirname(spec.outputPath), { recursive: true, mode: 0o700 });
    outFd = fs.openSync(
      spec.outputPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
      0o600,
    );
  } catch (err) {
    writeJsonAtomic(spec.exitPath, {
      exitCode: null,
      signal: null,
      error: `Failed to open orch output log: ${(err as Error).message}`,
      finishedAt: new Date().toISOString(),
    } satisfies OrchExitFile);
    return 0;
  }

  let closedFd = false;
  const closeOutFd = (): void => {
    if (closedFd) return;
    closedFd = true;
    try {
      fs.closeSync(outFd);
    } catch {
      // Ignore close error.
    }
  };

  return await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (exit: OrchExitFile): void => {
      if (settled) return;
      settled = true;
      closeOutFd();
      try {
        writeJsonAtomic(spec.exitPath, exit);
      } catch (err) {
        process.stderr.write(`Failed to write orch exit file: ${(err as Error).message}\n`);
      }
      resolve(0);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.binary, spec.args, {
        cwd: spec.cwd,
        stdio: ['ignore', outFd, outFd],
      });
    } catch (err) {
      finish({
        exitCode: null,
        signal: null,
        error: (err as Error).message || 'Failed to spawn orch',
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    try {
      writeJsonAtomic(spec.pidPath, {
        wrapperPid: process.pid,
        childPid: child.pid ?? null,
        startedAt,
        ...(spec.launchMode ? { launchMode: spec.launchMode } : {}),
      } satisfies OrchPidFile);
    } catch {
      // Best-effort pid file; exit.json remains authoritative.
    }

    child.once('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        error: err.message || 'Failed to run orch',
        finishedAt: new Date().toISOString(),
      });
    });

    child.once('close', (code, signal) => {
      finish({
        exitCode: typeof code === 'number' ? code : null,
        signal: signal ?? null,
        finishedAt: new Date().toISOString(),
      });
    });
  });
}

function defaultRunnerCommand(specPath: string): string[] {
  if (isNodeSea()) {
    return [process.execPath, 'orch-runner', specPath];
  }
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const indexJs = path.resolve(thisDir, '../index.js');
  const isTsRuntime = fileURLToPath(import.meta.url).endsWith('.ts');
  if (!isTsRuntime && fs.existsSync(indexJs)) {
    return [process.execPath, indexJs, 'orch-runner', specPath];
  }
  const indexTs = path.resolve(thisDir, '../index.ts');
  if (fs.existsSync(indexTs)) {
    try {
      const req = createRequire(import.meta.url);
      const tsxLoaderUrl = pathToFileURL(req.resolve('tsx')).href;
      return [process.execPath, '--import', tsxLoaderUrl, indexTs, 'orch-runner', specPath];
    } catch {
      return [process.execPath, indexTs, 'orch-runner', specPath];
    }
  }
  return [process.execPath, indexJs, 'orch-runner', specPath];
}

export function trySpawnViaSystemd(
  unitName: string,
  cwd: string,
  runnerCmd: string[],
  options?: TrySpawnSystemdOptions,
): Promise<boolean> {
  const spawnFn = options?.spawnFn ?? spawn;
  const isUnitActiveFn = options?.isUnitActiveFn ?? getSystemdUnitState;
  const timeoutMs = options?.timeoutMs ?? SYSTEMD_START_TIMEOUT_MS;
  const args = buildSystemdRunArgs(unitName, cwd, runnerCmd, options?.env ?? process.env);

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn('systemd-run', args, { stdio: 'ignore' });
    } catch {
      done(false);
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      // Set timedOut BEFORE kill() so a synchronous/microtask exit('SIGTERM') cannot beat this branch.
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited.
      }
      const hasRunnerState =
        (options?.pidPath ? fs.existsSync(options.pidPath) : false) ||
        (options?.exitPath ? fs.existsSync(options.exitPath) : false);
      if (hasRunnerState) {
        done(true);
        return;
      }
      isUnitActiveFn(unitName)
        // Fall back only on a definite 'inactive' unit; never double-spawn on 'active'/'unknown'/error.
        .then((state) => {
          if (state !== 'inactive') {
            done(true);
            return;
          }
          const hasStateAfterProbe =
            (options?.pidPath ? fs.existsSync(options.pidPath) : false) ||
            (options?.exitPath ? fs.existsSync(options.exitPath) : false);
          done(hasStateAfterProbe);
        })
        .catch(() => done(true));
    }, timeoutMs);
    timer.unref?.();

    child.once('error', () => {
      if (timedOut) return;
      done(false);
    });
    child.once('exit', (code) => {
      if (timedOut) return;
      done(code === 0);
    });
  });
}

export async function launchPreparedOrchRun(
  record: ActiveOrchRunRecord,
  options: {
    binary: string;
    runnerCommand?: (specPath: string) => string[];
    env?: NodeJS.ProcessEnv;
    trySystemd?: typeof trySpawnViaSystemd;
  },
): Promise<{ record: ActiveOrchRunRecord; usedSystemd: boolean }> {
  fs.mkdirSync(record.stateDir, { recursive: true, mode: 0o700 });

  const specPath = path.join(record.stateDir, 'spec.json');
  const outputPath = path.join(record.stateDir, 'output.log');
  const exitPath = path.join(record.stateDir, 'exit.json');
  const pidPath = path.join(record.stateDir, 'pid.json');

  const spec: OrchRunnerSpec = {
    binary: options.binary,
    args: ['run', '--max', String(record.maxIssues)],
    cwd: record.cwd,
    outputPath,
    exitPath,
    pidPath,
    launchMode: record.unitName ? 'systemd' : 'direct',
  };
  writeJsonAtomic(specPath, spec);

  const runnerCmd = options.runnerCommand
    ? options.runnerCommand(specPath)
    : defaultRunnerCommand(specPath);

  let usedSystemd = false;
  if (record.unitName) {
    const systemdLauncher = options.trySystemd ?? trySpawnViaSystemd;
    usedSystemd = await systemdLauncher(record.unitName, record.cwd, runnerCmd, {
      env: options.env ?? process.env,
      pidPath,
      exitPath,
    });
  }

  if (!usedSystemd) {
    if (spec.launchMode !== 'direct') {
      spec.launchMode = 'direct';
      writeJsonAtomic(specPath, spec);
    }
    const child = spawn(runnerCmd[0], runnerCmd.slice(1), {
      cwd: record.cwd,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    const { unitName: _drop, ...withoutUnit } = record;
    return { record: withoutUnit, usedSystemd: false };
  }

  return { record, usedSystemd: true };
}

export async function spawnDetachedOrch(
  options: SpawnDetachedOrchOptions,
): Promise<ActiveOrchRunRecord> {
  const prepared = prepareOrchRunRecord(options);
  const { record } = await launchPreparedOrchRun(prepared, {
    binary: options.binary,
    runnerCommand: options.runnerCommand,
    env: options.env,
  });
  return record;
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const SYSTEMD_ACTIVE_STATES = new Set(['active', 'activating', 'reloading', 'deactivating']);
const SYSTEMD_INACTIVE_STATES = new Set(['inactive', 'failed', 'dead']);
const SYSTEMD_PROBE_ERROR_RE =
  /failed to connect to bus|d-?bus|no such file|permission denied|timed? ?out|connection refused/i;

export function getSystemdUnitState(
  unitName: string,
  options?: { execFileFn?: typeof execFile },
): Promise<SystemdUnitState> {
  const execFn = options?.execFileFn ?? execFile;
  return new Promise((resolve) => {
    execFn(
      'systemctl',
      ['--user', 'is-active', unitName],
      { timeout: SYSTEMD_START_TIMEOUT_MS, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const status = String(stdout ?? '').trim().toLowerCase();
        if (SYSTEMD_ACTIVE_STATES.has(status)) {
          resolve('active');
          return;
        }
        if (!err) {
          resolve('unknown');
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        if (
          execErr.killed ||
          execErr.signal ||
          execErr.code === 'ENOENT' ||
          SYSTEMD_PROBE_ERROR_RE.test(String(stderr ?? '')) ||
          SYSTEMD_PROBE_ERROR_RE.test(execErr.message ?? '')
        ) {
          resolve('unknown');
          return;
        }
        if (SYSTEMD_INACTIVE_STATES.has(status)) {
          resolve('inactive');
          return;
        }
        resolve('unknown');
      },
    );
  });
}

async function buildDoneResultFromExit(
  record: ActiveOrchRunRecord,
  exit: OrchExitFile,
  outputPath: string,
  gitRunner?: GitRunner,
): Promise<OrchPollResult> {
  const output = readTailFile(outputPath, MAX_SHELL_OUTPUT_BYTES);
  const summaryJson = findNewOrchSummary(record.cwd, record.existingRunDirs, record.startedAt);
  const githubRepo = await getGitHubRepoForCwd(record.cwd, gitRunner);
  const parsed = parseOrchRunOutcome({
    exitCode: exit.exitCode,
    signal: exit.signal,
    summaryJson,
    output,
    spawnError: exit.error,
    githubRepo,
  });
  return {
    done: true,
    runStatus: parsed.runStatus,
    orchOutcome: parsed.orchOutcome,
    orchItems: parsed.orchItems,
    exitCode: exit.exitCode,
    output,
    ...(parsed.error !== undefined ? { error: parsed.error } : {}),
  };
}

export async function pollOrchRunStatus(
  record: ActiveOrchRunRecord,
  options?: {
    nowMs?: number;
    startTimeoutMs?: number;
    gitRunner?: GitRunner;
    isUnitActiveFn?: (unitName: string) => Promise<SystemdUnitState>;
  },
): Promise<OrchPollResult> {
  const exitPath = path.join(record.stateDir, 'exit.json');
  const pidPath = path.join(record.stateDir, 'pid.json');
  const outputPath = path.join(record.stateDir, 'output.log');
  const getUnitStateFn = options?.isUnitActiveFn ?? getSystemdUnitState;

  const exit = readJsonSafe<OrchExitFile>(exitPath);
  if (exit) {
    return buildDoneResultFromExit(record, exit, outputPath, options?.gitRunner);
  }

  const pidInfo = readJsonSafe<OrchPidFile>(pidPath);
  if (pidInfo) {
    const hasAlivePid = isPidAlive(pidInfo.wrapperPid) || isPidAlive(pidInfo.childPid);
    if (record.unitName && pidInfo.launchMode !== 'direct') {
      const unitState = await getUnitStateFn(record.unitName);
      if (unitState === 'active') {
        return { done: false };
      }
      // Re-check exit.json once to avoid missing an atomic rename right before wrapper exit.
      const exitRetry = readJsonSafe<OrchExitFile>(exitPath);
      if (exitRetry) {
        return buildDoneResultFromExit(record, exitRetry, outputPath, options?.gitRunner);
      }
      // Only fall back to PID liveness on 'unknown'; a definite 'inactive' unit wins over reused PIDs.
      if (unitState === 'unknown' && hasAlivePid) {
        return { done: false };
      }
      return {
        done: true,
        runStatus: 'failed',
        orchOutcome: 'error',
        orchItems: [],
        exitCode: null,
        output: readTailFile(outputPath, MAX_SHELL_OUTPUT_BYTES),
        error: 'orch process terminated unexpectedly',
      };
    }

    if (!hasAlivePid) {
      const exitRetry = readJsonSafe<OrchExitFile>(exitPath);
      if (exitRetry) {
        return buildDoneResultFromExit(record, exitRetry, outputPath, options?.gitRunner);
      }
      return {
        done: true,
        runStatus: 'failed',
        orchOutcome: 'error',
        orchItems: [],
        exitCode: null,
        output: readTailFile(outputPath, MAX_SHELL_OUTPUT_BYTES),
        error: 'orch process terminated unexpectedly',
      };
    }
    return { done: false };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const startTimeoutMs = options?.startTimeoutMs ?? ORCH_START_TIMEOUT_MS;
  const startedAtMs = Date.parse(record.startedAt);
  const elapsedMs = Number.isFinite(startedAtMs) ? nowMs - startedAtMs : 0;
  if (elapsedMs >= startTimeoutMs) {
    if (record.unitName) {
      const unitState = await getUnitStateFn(record.unitName);
      // Re-check exit.json and pid.json after the awaited probe.
      const exitRetry = readJsonSafe<OrchExitFile>(exitPath);
      if (exitRetry) {
        return buildDoneResultFromExit(record, exitRetry, outputPath, options?.gitRunner);
      }
      if (readJsonSafe<OrchPidFile>(pidPath)) {
        return { done: false };
      }
      if (unitState === 'active') return { done: false };
      if (unitState === 'unknown' && elapsedMs < startTimeoutMs * 4) return { done: false };
    }
    return {
      done: true,
      runStatus: 'failed',
      orchOutcome: 'error',
      orchItems: [],
      exitCode: null,
      output: readTailFile(outputPath, MAX_SHELL_OUTPUT_BYTES),
      error: record.unitName
        ? 'orch runner failed to start'
        : 'orch runner timed out before starting',
    };
  }

  return { done: false };
}

export function cleanupOrchStateDir(stateDir: string): void {
  try {
    fs.rmSync(stateDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

export function pruneOrphanedOrchStateDirs(
  stateRoot: string,
  activeStateDirs: ReadonlySet<string>,
): void {
  const normalizedActive = new Set([...activeStateDirs].map((p) => path.resolve(p)));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(stateRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.resolve(stateRoot, entry.name);
    if (normalizedActive.has(fullPath)) continue;
    const pidInfo = readJsonSafe<OrchPidFile>(path.join(fullPath, 'pid.json'));
    if (pidInfo && (isPidAlive(pidInfo.wrapperPid) || isPidAlive(pidInfo.childPid))) {
      continue;
    }
    cleanupOrchStateDir(fullPath);
  }
}
