import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ActivityToolSummary, SubagentInfo } from '@tillr/shared';
import { isValidConversationId } from '../history/agyHistory.js';
import { MAX_RECENT_TOOLS, SUBAGENT_ACTIVITY_THROTTLE_MS } from './subagentTracker.js';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

const DEFAULT_POLL_INTERVAL_MS = 750;
const TOOL_SUMMARY_KEYS = [
  'command',
  'CommandLine',
  'file_path',
  'Path',
  'path',
  'pattern',
  'Pattern',
  'description',
  'query',
  'Query',
  'url',
  'Url',
  'Role',
  'Recipient',
  'prompt',
  'Prompt',
] as const;

const CONVERSATION_ID_RE = /"conversationId"\s*:\s*"([A-Za-z0-9._-]+)"/;
const SENDER_RE = /\bsender=([A-Za-z0-9._-]+)/g;

export interface AgySubagentTrackerOptions {
  brainDir?: string;
  summariesDbPath?: string;
  pollIntervalMs?: number;
  now?: () => number;
}

interface ChildRow {
  conversation_id: string;
  agent_name: unknown;
  status: unknown;
  killed: unknown;
  not_fully_idle: unknown;
  step_count: unknown;
}

interface DbCache {
  key: string;
  rows: ChildRow[];
}

interface TrackedEntry {
  info: SubagentInfo;
  childConversationId?: string;
  childOffset: number;
  childHasTranscript: boolean;
  sawRunningInDb: boolean;
  revived: boolean;
  minStepCountForDone: number;
  lastSeenStepCount: number;
  lastPlannerHadToolCalls?: boolean;
  toolSeq: number;
}

function statKey(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function truncateOneLine(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function unwrapJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function summarizeAgyToolArgs(args: unknown): string | undefined {
  if (!isObj(args)) return undefined;
  for (const key of TOOL_SUMMARY_KEYS) {
    if (!(key in args)) continue;
    const unwrapped = unwrapJsonString(args[key]);
    const val = str(unwrapped);
    if (val) return truncateOneLine(val, 80);
  }
  return undefined;
}

function extractTextFields(obj: Obj): string {
  const parts: string[] = [];
  for (const key of ['content', 'output', 'message', 'text']) {
    const v = obj[key];
    if (typeof v === 'string') parts.push(v);
    else if (v !== undefined) parts.push(JSON.stringify(v));
  }
  return parts.length > 0 ? parts.join('\n') : JSON.stringify(obj);
}

function cloneSubagent(a: SubagentInfo): SubagentInfo {
  return {
    ...a,
    ...(a.recentTools ? { recentTools: a.recentTools.map((t) => ({ ...t })) } : {}),
    ...(a.changedFiles ? { changedFiles: [...a.changedFiles] } : {}),
  };
}

function finalizeRunningTools(info: SubagentInfo): void {
  if (!info.recentTools) return;
  for (const t of info.recentTools) {
    if (t.status === 'running') t.status = 'done';
  }
}

/**
 * Incrementally reads newly appended complete newline-terminated lines from `file`
 * starting at byte offset `offset`. Returns the new byte offset, whether the file
 * exists, and the parsed JSON objects for each complete line.
 */
function readNewJsonlLines(
  file: string,
  offset: number,
): { exists: boolean; nextOffset: number; lines: Obj[] } {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { exists: false, nextOffset: offset, lines: [] };
  }
  let start = offset;
  if (size < start) start = 0;
  if (size === start) return { exists: true, nextOffset: start, lines: [] };

  const length = size - start;
  const buf = Buffer.allocUnsafe(length);
  let fd: number | undefined;
  let bytesRead = 0;
  try {
    fd = fs.openSync(file, 'r');
    bytesRead = fs.readSync(fd, buf, 0, length, start);
  } catch {
    return { exists: false, nextOffset: offset, lines: [] };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const slice = buf.subarray(0, bytesRead);
  const lastNewline = slice.lastIndexOf(0x0a); // '\n'
  if (lastNewline < 0) {
    return { exists: true, nextOffset: start, lines: [] };
  }

  const completeBuf = slice.subarray(0, lastNewline + 1);
  const text = completeBuf.toString('utf8');
  const lines: Obj[] = [];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isObj(parsed)) lines.push(parsed);
    } catch {
      // Ignore malformed line.
    }
  }
  return { exists: true, nextOffset: start + completeBuf.length, lines };
}

/**
 * Tracks native Antigravity (`agy`) subagents by combining live tool events with
 * incremental transcript.jsonl tailing and read-only conversation_summaries.db polling.
 */
export class AgySubagentTracker {
  private readonly brainDir: string;
  private readonly summariesDbPath: string;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  private entries: TrackedEntry[] = [];
  private sessionId?: string;
  private turnStarted = false;
  private baselined = false;
  private dbBaselineReady = false;
  private parentOffset = 0;
  private knownChildIdsBeforeTurn = new Set<string>();
  private reportedToParent = new Set<string>();
  private dbCache: DbCache | null = null;

  private pollTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private lastEmitAt = 0;

  constructor(
    private readonly onChange: (subagents: SubagentInfo[]) => void,
    options: AgySubagentTrackerOptions = {},
  ) {
    const home = os.homedir();
    this.brainDir = options.brainDir ?? path.join(home, '.gemini', 'antigravity-cli', 'brain');
    this.summariesDbPath =
      options.summariesDbPath ??
      path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  hasRunningAgents(): boolean {
    return this.entries.some((e) => e.info.status === 'running');
  }

  setSessionId(sessionId: string): void {
    if (!sessionId || !isValidConversationId(sessionId)) return;
    if (this.sessionId !== sessionId) {
      this.sessionId = sessionId;
      this.parentOffset = 0;
      this.baselined = false;
      this.dbBaselineReady = false;
      this.knownChildIdsBeforeTurn.clear();
      this.reportedToParent.clear();
      this.dbCache = null;
    }
    if (this.turnStarted && !this.baselined) {
      this.captureBaseline();
    }
  }

  startTurn(): void {
    const kept = this.entries.filter((e) => e.info.status === 'running');
    const dropped = kept.length !== this.entries.length;
    this.entries = kept;
    this.turnStarted = true;
    if (this.sessionId) {
      this.captureBaseline();
    } else {
      this.baselined = false;
      this.dbBaselineReady = false;
    }
    if (dropped) this.flush();
  }

  onToolUse(toolId: string, name: string, input: unknown): void {
    const obj = isObj(input) ? input : {};
    if (name === 'invoke_subagent') {
      if (this.entries.some((e) => e.info.id === toolId)) return;
      const role = str(obj.Role);
      const typeName = str(obj.TypeName);
      const model = str(obj.Model);
      const displayName = role || typeName || 'Subagent';
      const activity =
        model && model !== 'inherit'
          ? typeName
            ? `${typeName} · ${model}`
            : model
          : typeName
            ? `Running ${typeName}`
            : 'Starting subagent';
      this.entries.push({
        info: {
          id: toolId,
          toolUseId: toolId,
          name: displayName,
          status: 'running',
          kind: 'subagent',
          engine: 'agy',
          activity,
          startedAt: this.nowIso(),
        },
        childOffset: 0,
        childHasTranscript: false,
        sawRunningInDb: false,
        revived: false,
        minStepCountForDone: 0,
        lastSeenStepCount: 0,
        toolSeq: 0,
      });
      this.flush();
      this.startPolling();
      return;
    }

    if (name === 'send_message') {
      const recipient = str(obj.Recipient);
      if (!recipient) return;
      const entry = this.entries.find(
        (e) =>
          e.childConversationId === recipient &&
          (e.info.status === 'done' || e.info.status === 'error'),
      );
      if (!entry) return;
      entry.info.status = 'running';
      delete entry.info.endedAt;
      delete entry.info.error;
      entry.info.activity = 'Resumed';
      entry.revived = true;
      entry.sawRunningInDb = false;
      entry.minStepCountForDone = entry.lastSeenStepCount;
      this.dbCache = null;
      this.reportedToParent.delete(recipient);
      this.flush();
      this.startPolling();
      return;
    }

    if (name === 'manage_subagents') {
      const action = str(obj.Action);
      let changed = false;
      if (action === 'kill' && Array.isArray(obj.ConversationIds)) {
        const ids = new Set(obj.ConversationIds.filter((v): v is string => typeof v === 'string'));
        for (const entry of this.entries) {
          if (
            entry.info.status === 'running' &&
            entry.childConversationId &&
            ids.has(entry.childConversationId)
          ) {
            this.markEntryError(entry, 'Killed');
            changed = true;
          }
        }
      } else if (action === 'kill_all') {
        for (const entry of this.entries) {
          if (entry.info.status === 'running') {
            this.markEntryError(entry, 'Killed');
            changed = true;
          }
        }
      }
      if (changed) {
        if (!this.hasRunningAgents()) this.stopPolling();
        this.flush();
      }
    }
  }

  onToolResult(toolId: string, output: string, isError: boolean): void {
    const entry = this.entries.find((e) => e.info.toolUseId === toolId);
    if (!entry) return;
    if (isError) {
      if (entry.info.status !== 'running') return;
      this.markEntryError(entry, output.trim().slice(0, 120) || 'Failed');
      if (!this.hasRunningAgents()) this.stopPolling();
      this.flush();
      return;
    }
    if (!entry.childConversationId) {
      const match = CONVERSATION_ID_RE.exec(output);
      if (match?.[1] && isValidConversationId(match[1])) {
        entry.childConversationId = match[1];
      }
    }
  }

  poll(): void {
    let statusChanged = false;
    let activityChanged = false;

    const boundIds = new Set<string>();
    for (const entry of this.entries) {
      if (entry.childConversationId) boundIds.add(entry.childConversationId);
    }

    const discoveredChildIds: string[] = [];

    const parentPath = this.parentTranscriptPath();
    if (parentPath) {
      const parentRes = readNewJsonlLines(parentPath, this.parentOffset);
      this.parentOffset = parentRes.nextOffset;
      for (const line of parentRes.lines) {
        if (line.type === 'GENERIC') {
          const text = extractTextFields(line);
          if (text.includes('Created the following subagent:')) {
            const match = CONVERSATION_ID_RE.exec(text);
            const id = match?.[1];
            if (id && isValidConversationId(id) && !this.knownChildIdsBeforeTurn.has(id) && !boundIds.has(id)) {
              discoveredChildIds.push(id);
              boundIds.add(id);
            }
          }
        } else if (line.type === 'SYSTEM_MESSAGE') {
          const text = extractTextFields(line);
          SENDER_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = SENDER_RE.exec(text)) !== null) {
            if (m[1] && isValidConversationId(m[1])) this.reportedToParent.add(m[1]);
          }
        }
      }
    }

    const rows = this.readChildRows();
    const rowById = new Map<string, ChildRow>();
    if (rows !== null) {
      if (!this.dbBaselineReady) {
        this.knownChildIdsBeforeTurn = new Set(rows.map((r) => r.conversation_id));
        this.dbBaselineReady = true;
      }
      for (const row of rows) {
        rowById.set(row.conversation_id, row);
        if (!this.knownChildIdsBeforeTurn.has(row.conversation_id) && !boundIds.has(row.conversation_id)) {
          discoveredChildIds.push(row.conversation_id);
          boundIds.add(row.conversation_id);
        }
      }
    }

    if (discoveredChildIds.length > 0) {
      let idx = 0;
      for (const entry of this.entries) {
        if (idx >= discoveredChildIds.length) break;
        if (entry.info.status === 'running' && !entry.childConversationId) {
          entry.childConversationId = discoveredChildIds[idx++];
        }
      }
    }

    for (const entry of this.entries) {
      if (entry.info.status !== 'running' || !entry.childConversationId) continue;
      const childId = entry.childConversationId;
      const childPath = this.transcriptPath(childId);

      const childRes = childPath
        ? readNewJsonlLines(childPath, entry.childOffset)
        : { exists: false, nextOffset: entry.childOffset, lines: [] };
      if (childRes.exists) entry.childHasTranscript = true;
      entry.childOffset = childRes.nextOffset;

      for (const line of childRes.lines) {
        if (line.type === 'PLANNER_RESPONSE') {
          const calls = line.tool_calls;
          if (Array.isArray(calls) && calls.length > 0) {
            entry.lastPlannerHadToolCalls = true;
            for (const tc of calls) {
              if (!isObj(tc)) continue;
              const tcName = str(tc.name) ?? 'tool';
              const summary = summarizeAgyToolArgs(tc.args);
              const recent: ActivityToolSummary[] =
                entry.info.recentTools ?? (entry.info.recentTools = []);
              entry.info.toolCount = (entry.info.toolCount ?? 0) + 1;
              recent.push({
                id: str(tc.id) ?? `${entry.info.id}-t-${++entry.toolSeq}`,
                name: tcName,
                ...(summary ? { summary } : {}),
                status: 'running',
              });
              if (recent.length > MAX_RECENT_TOOLS) {
                recent.splice(0, recent.length - MAX_RECENT_TOOLS);
              }
              entry.info.activity = (summary ? `${tcName}: ${summary}` : tcName).slice(0, 120);
              activityChanged = true;
            }
          } else {
            entry.lastPlannerHadToolCalls = false;
          }
        } else if (line.type === 'GENERIC') {
          const oldest = entry.info.recentTools?.find((t) => t.status === 'running');
          if (oldest) {
            const isErr =
              line.status === 'ERROR' ||
              (typeof line.exit_code === 'number' && line.exit_code !== 0);
            oldest.status = isErr ? 'error' : 'done';
            activityChanged = true;
          }
        }
      }

      const row = rowById.get(childId);
      if (row) {
        const stepCount = Number(row.step_count);
        const finiteSteps = Number.isFinite(stepCount) ? stepCount : 0;
        entry.lastSeenStepCount = finiteSteps;
        if (Boolean(row.killed)) {
          this.markEntryError(entry, 'Killed');
          statusChanged = true;
        } else if (
          row.status === 'CASCADE_RUN_STATUS_IDLE' &&
          !row.not_fully_idle &&
          (
            entry.sawRunningInDb ||
            finiteSteps > entry.minStepCountForDone ||
            (!entry.revived && (finiteSteps > 0 || entry.childHasTranscript))
          )
        ) {
          this.markEntryDone(entry);
          statusChanged = true;
        } else if (
          row.status === 'CASCADE_RUN_STATUS_RUNNING' ||
          row.status === 'CASCADE_RUN_STATUS_BUSY' ||
          row.status === 'CASCADE_RUN_STATUS_CANCELING' ||
          Boolean(row.not_fully_idle)
        ) {
          entry.sawRunningInDb = true;
        }
      } else if (this.reportedToParent.has(childId) && entry.lastPlannerHadToolCalls === false) {
        this.markEntryDone(entry);
        statusChanged = true;
      }
    }

    if (!this.hasRunningAgents()) {
      this.stopPolling();
    }

    if (statusChanged) {
      this.flush();
    } else if (activityChanged) {
      this.scheduleFlush();
    }
  }

  onTurnComplete(): void {
    this.poll();
    let changed = false;
    for (const entry of this.entries) {
      if (entry.info.status === 'running') {
        this.markEntryDone(entry);
        changed = true;
      }
    }
    this.stopPolling();
    if (changed || this.flushTimer) {
      this.flush();
    }
  }

  clear(): void {
    this.stopPolling();
    this.cancelFlushTimer();
    const hadEntries = this.entries.length > 0;
    this.entries = [];
    this.turnStarted = false;
    this.baselined = false;
    this.dbBaselineReady = false;
    this.parentOffset = 0;
    this.knownChildIdsBeforeTurn.clear();
    this.reportedToParent.clear();
    this.dbCache = null;
    if (hadEntries) {
      this.lastEmitAt = this.now();
      this.onChange([]);
    }
  }

  private transcriptPath(id: string): string | null {
    if (!isValidConversationId(id)) return null;
    const base = path.resolve(this.brainDir);
    const resolved = path.resolve(base, id, '.system_generated', 'logs', 'transcript.jsonl');
    if (!resolved.startsWith(base + path.sep)) return null;
    return resolved;
  }

  private parentTranscriptPath(): string | null {
    if (!this.sessionId) return null;
    return this.transcriptPath(this.sessionId);
  }

  private captureBaseline(): void {
    const pPath = this.parentTranscriptPath();
    this.parentOffset = pPath ? fileSize(pPath) : 0;
    const rows = this.readChildRows();
    if (rows !== null) {
      this.knownChildIdsBeforeTurn = new Set(rows.map((r) => r.conversation_id));
      this.dbBaselineReady = true;
    } else {
      this.knownChildIdsBeforeTurn.clear();
      this.dbBaselineReady = false;
    }
    this.baselined = true;
  }

  private readChildRows(): ChildRow[] | null {
    if (!this.sessionId) return null;
    const key = `${statKey(this.summariesDbPath)}|${statKey(`${this.summariesDbPath}-wal`)}|${this.sessionId}`;
    if (this.dbCache && this.dbCache.key === key) {
      return this.dbCache.rows;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.summariesDbPath, { readOnly: true });
      const rawRows = db
        .prepare(
          `SELECT conversation_id, agent_name, status, killed, not_fully_idle, step_count
           FROM conversation_summaries
           WHERE parent_conversation_id = ? OR spawner_conversation_id = ?
           ORDER BY rowid ASC`,
        )
        .all(this.sessionId, this.sessionId) as Array<Record<string, unknown>>;
      const rows: ChildRow[] = [];
      for (const r of rawRows) {
        if (typeof r.conversation_id === 'string' && isValidConversationId(r.conversation_id)) {
          rows.push({
            conversation_id: r.conversation_id,
            agent_name: r.agent_name,
            status: r.status,
            killed: r.killed,
            not_fully_idle: r.not_fully_idle,
            step_count: r.step_count,
          });
        }
      }
      this.dbCache = { key, rows };
      return rows;
    } catch {
      this.dbCache = null;
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  private markEntryDone(entry: TrackedEntry): void {
    entry.info.status = 'done';
    entry.info.endedAt = this.nowIso();
    finalizeRunningTools(entry.info);
  }

  private markEntryError(entry: TrackedEntry, error: string): void {
    entry.info.status = 'error';
    entry.info.error = error;
    entry.info.endedAt = this.nowIso();
    finalizeRunningTools(entry.info);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private startPolling(): void {
    if (this.pollTimer || !this.hasRunningAgents()) return;
    this.pollTimer = setInterval(() => {
      if (!this.hasRunningAgents()) {
        this.stopPolling();
        return;
      }
      this.poll();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleFlush(): void {
    const wait = this.lastEmitAt + SUBAGENT_ACTIVITY_THROTTLE_MS - this.now();
    if (wait <= 0) {
      this.flush();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), wait);
      this.flushTimer.unref?.();
    }
  }

  private cancelFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private flush(): void {
    this.cancelFlushTimer();
    this.lastEmitAt = this.now();
    this.onChange(this.entries.map((e) => cloneSubagent(e.info)));
  }
}
