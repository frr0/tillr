import { execFile } from 'node:child_process';
import type { GithubIdentity, GhRunner } from './types.js';

export const DEFAULT_GH_TIMEOUT_MS = 30_000;
const MAX_GH_BUFFER_BYTES = 4 * 1024 * 1024;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function defaultGhRunner(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { cwd, timeout: timeoutMs, maxBuffer: MAX_GH_BUFFER_BYTES }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message || 'gh command failed'));
        return;
      }
      resolve(stdout);
    });
  });
}

/** Caches a resolved login for a few minutes; failures are never cached. */
export function createGithubIdentity(options?: {
  runGh?: GhRunner;
  ttlMs?: number;
  now?: () => number;
}): GithubIdentity {
  const runGh = options?.runGh ?? defaultGhRunner;
  const ttlMs = options?.ttlMs ?? LOGIN_TTL_MS;
  const now = options?.now ?? Date.now;
  let cached: { login: string; at: number } | undefined;
  return {
    async login(cwd) {
      if (cached && now() - cached.at < ttlMs) return cached.login;
      try {
        const login = (await runGh(['api', 'user', '--jq', '.login'], cwd, DEFAULT_GH_TIMEOUT_MS)).trim();
        if (!LOGIN_RE.test(login)) return null;
        cached = { login, at: now() };
        return login;
      } catch {
        return null;
      }
    },
  };
}
