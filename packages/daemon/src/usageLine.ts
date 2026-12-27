import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cacheBase } from './platformDirs.js';

/**
 * Bridge to the optional `usage-line` script (agy-config repo), which computes the one-line usage
 * summary of a turn. Every function is best effort: without the script, no line is shown.
 */
const TIMEOUT_MS = 2000;
const USAGE_LINE_RE = /\| \d+K eq\b/;

function run(mode: string, data: unknown): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.env.USAGE_LINE_BIN || 'usage-line', [mode], {
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: TIMEOUT_MS,
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.trim()));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(data));
  });
}

/** Extracts the line from the notice Claude Code emits for the `usage-line stop` hook. */
export function parseStopHookUsage(content: unknown): string | undefined {
  if (typeof content !== 'string' || !USAGE_LINE_RE.test(content)) return undefined;
  return content.replace(/^Stop says:\s*/, '').trim();
}

type ClaudeLimitsListener = (rateLimitInfo: unknown) => void;
const claudeLimitsListeners = new Set<ClaudeLimitsListener>();

/** Observes the limits Claude sessions report; returns the unsubscribe function. */
export function onClaudeLimits(listener: ClaudeLimitsListener): () => void {
  claudeLimitsListeners.add(listener);
  return () => claudeLimitsListeners.delete(listener);
}

/**
 * Headless Claude never runs the status line that normally records the 5h/7d limits, so record
 * them from the stream; otherwise the usage line would show stale percentages.
 */
export async function recordClaudeLimits(rateLimitInfo: unknown): Promise<void> {
  for (const listener of claudeLimitsListeners) {
    try {
      listener(rateLimitInfo);
    } catch (err) {
      console.warn(`[quota] claude limits listener failed: ${(err as Error).message}`);
    }
  }
  const windows = (rateLimitInfo as { unifiedWindows?: unknown } | undefined)?.unifiedWindows;
  if (!windows || typeof windows !== 'object') return;
  const limits: Record<string, unknown> = {};
  for (const key of ['five_hour', 'seven_day']) {
    const win = (windows as Record<string, { utilization?: unknown; resetsAt?: unknown }>)[key];
    if (typeof win?.utilization !== 'number') continue;
    limits[key] = {
      used_percentage: Math.round(win.utilization * 1000) / 10,
      resets_at: win.resetsAt,
    };
  }
  if (Object.keys(limits).length > 0) await run('statusline', { rate_limits: limits });
}

export async function recordAgyQuota(buckets: Record<string, unknown>): Promise<void> {
  if (Object.keys(buckets).length > 0) await run('agy-statusline', { quota: buckets });
}

/** Line of the agy turn started at `turnStartMs`, or undefined if its Stop hook saved none. */
export async function readAgyUsage(
  conversationId: string,
  turnStartMs: number,
): Promise<string | undefined> {
  const cache = cacheBase();
  const file = path.join(cache, 'usage-line', 'agy', `${path.basename(conversationId)}.json`);
  try {
    // An older file belongs to a previous turn.
    if ((await fs.stat(file)).mtimeMs < turnStartMs) return undefined;
  } catch {
    return undefined;
  }
  const line = await run('agy-statusline', { conversation_id: conversationId });
  return USAGE_LINE_RE.test(line) ? line : undefined;
}
