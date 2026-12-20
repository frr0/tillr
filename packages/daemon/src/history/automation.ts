import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentType } from '@shellgui/shared';

/** Facts read from a transcript that the classification needs. Cached with the summary. */
export interface AutomationSignals {
  /** The first user prompt looks like an automated review request. */
  reviewerPrompt: boolean;
  /** Claude transcript `entrypoint` of the first user line. */
  entrypoint?: string;
  /** ISO timestamp of the first user line (Claude only). */
  firstTimestamp?: string;
}

/** Per-request state for the registry-dependent part of the decision. Never cached. */
export interface AutomationContext {
  /** Conversation ids Helm itself started or resumed. */
  registered: ReadonlySet<string>;
  /** Epoch ms when the registry was first created; null disables the time-based rule. */
  since: number | null;
  /** Conversation ids with a RUNNING session in the daemon (merely viewed chats do not count). */
  live: ReadonlySet<string>;
  /** Antigravity conversations that have a parent conversation. */
  agyParents: ReadonlySet<string>;
  tmpDir: string;
}

export interface ClassifyInput {
  agent: AgentType;
  id: string;
  cwd: string;
  signals: AutomationSignals;
}

const REVIEWER_PROMPT = /^(\/plan\s+)?You are an independent (code )?reviewer\b/i;

export function isReviewerPrompt(rawPrompt: string): boolean {
  return REVIEWER_PROMPT.test(rawPrompt.trim());
}

export function isInsideDir(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** True when the chat was started by automation (subagent, review, headless probe) rather than by the user. */
export function classifyAutomated(input: ClassifyInput, ctx: AutomationContext): boolean {
  const { agent, id, cwd, signals } = input;
  const registered = ctx.registered.has(id);
  if (registered && ctx.live.has(id)) return false;
  if (agent === 'agy' && ctx.agyParents.has(id)) return true;
  if ((agent === 'agy' || agent === 'claude') && signals.reviewerPrompt) return true;
  if (agent === 'claude' && signals.entrypoint === 'sdk-cli') {
    // Helm's own chats also use sdk-cli, so a chat it started is never judged by that alone.
    if (registered) return false;
    if (isInsideDir(cwd, ctx.tmpDir)) return true;
    if (ctx.since !== null && signals.firstTimestamp) {
      const first = Date.parse(signals.firstTimestamp);
      if (!Number.isNaN(first) && first > ctx.since) return true;
    }
  }
  return false;
}

export function defaultAgySummariesDbPath(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
}

interface ParentsCache {
  key: string;
  ids: Set<string>;
}
const parentsCache = new Map<string, ParentsCache>();

function statKey(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

/**
 * Ids of Antigravity conversations that have a parent (i.e. were spawned as subagents).
 * Cached on the mtime/size of the database and of its -wal file, since SQLite in WAL mode
 * appends there without touching the main file. A missing, locked or changed database yields
 * an empty set.
 */
export function readAgyParentIds(dbPath: string = defaultAgySummariesDbPath()): Set<string> {
  const key = `${statKey(dbPath)}|${statKey(`${dbPath}-wal`)}`;
  const cached = parentsCache.get(dbPath);
  if (cached && cached.key === key) return cached.ids;
  const ids = new Set<string>();
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id FROM conversation_summaries
         WHERE (parent_conversation_id IS NOT NULL AND parent_conversation_id != '')
            OR nesting_depth > 0`,
      )
      .all() as Array<{ conversation_id: unknown }>;
    for (const r of rows) if (typeof r.conversation_id === 'string') ids.add(r.conversation_id);
  } catch {
    // Missing, locked or incompatible database: no parents known. Not cached, so it is retried.
    parentsCache.delete(dbPath);
    return new Set();
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
  parentsCache.set(dbPath, { key, ids });
  return ids;
}
