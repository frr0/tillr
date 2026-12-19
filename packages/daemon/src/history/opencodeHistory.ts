import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, MessagePart, ToolCallBlock } from '@shellgui/shared';

const LIST_LIMIT = 200;

function toIso(ms: unknown): string {
  const date = new Date(Number(ms));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

export function defaultOpencodeDbPath(): string {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataHome, 'opencode', 'opencode.db');
}

/** Runs `fn` on a read-only handle; a missing, locked or incompatible database yields `fallback`. */
function withDb<T>(dbPath: string, fallback: T, fn: (db: DatabaseSync) => T): T {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function truncateTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? clean.slice(0, 77) + '...' : clean;
}

export async function listOpencodeConversations(
  dbPath: string = defaultOpencodeDbPath(),
  activeIds: Set<string> = new Set(),
): Promise<ConversationSummary[]> {
  return withDb<ConversationSummary[]>(dbPath, [], (db) => {
    const rows = db
      .prepare(
        `SELECT id, directory, title, time_updated FROM session_v2
         WHERE parent_id IS NULL AND time_archived IS NULL
         ORDER BY time_updated DESC LIMIT ?`,
      )
      .all(LIST_LIMIT) as Array<{ id: string; directory: string; title: string | null; time_updated: number }>;
    return rows.map((r) => ({
      id: String(r.id),
      agent: 'opencode' as const,
      title: truncateTitle(r.title || '') || 'Untitled',
      cwd: String(r.directory ?? ''),
      updatedAt: toIso(r.time_updated),
      running: activeIds.has(r.id),
    }));
  });
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n');
}

export async function readOpencodeConversation(
  id: string,
  dbPath: string = defaultOpencodeDbPath(),
): Promise<ChatMessage[]> {
  return withDb<ChatMessage[]>(dbPath, [], (db) => {
    const rows = db
      .prepare('SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq')
      .all(id) as Array<{ id: string; type: string; time_created: number; data: string }>;

    // Recent opencode versions keep the blocks of a reply in session_part, not in the message row.
    const partsByMessage = new Map<string, Array<Record<string, any>>>();
    try {
      const partRows = db
        .prepare('SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal')
        .all(id) as Array<{ message_id: string; data: string }>;
      for (const p of partRows) {
        try {
          const block = JSON.parse(p.data);
          if (block && typeof block === 'object') {
            const list = partsByMessage.get(p.message_id) ?? [];
            list.push(block);
            partsByMessage.set(p.message_id, list);
          }
        } catch {
          // Skip malformed parts.
        }
      }
    } catch {
      // No session_part table: rely on inline content only.
    }

    const messages: ChatMessage[] = [];
    // Consecutive assistant rows are the steps of one turn: merge them into a single reply.
    let reply: { msg: ChatMessage; texts: string[]; thinking: string[] } | null = null;
    const closeReply = () => {
      if (!reply) return;
      reply.msg.text = reply.texts.join('\n\n');
      if (reply.thinking.length > 0) reply.msg.thinking = reply.thinking.join('\n\n');
      messages.push(reply.msg);
      reply = null;
    };

    for (const row of rows) {
      let data: Record<string, any>;
      try {
        data = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!data || typeof data !== 'object') continue;
      const createdAt = toIso(row.time_created);

      if (row.type === 'user') {
        closeReply();
        messages.push({
          id: `opencode-u-${row.id}`,
          role: 'user',
          text: typeof data.text === 'string' ? data.text : '',
          createdAt,
        });
      } else if (row.type === 'assistant') {
        const blocks: Array<Record<string, any>> =
          Array.isArray(data.content) && data.content.length > 0
            ? data.content
            : (partsByMessage.get(row.id) ?? []);
        if (!reply) {
          reply = { msg: { id: `opencode-a-${row.id}`, role: 'assistant', text: '', createdAt }, texts: [], thinking: [] };
        }
        const msg = reply.msg;
        for (const block of blocks) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            reply.texts.push(block.text);
            if (block.text.trim()) {
              const parts: MessagePart[] = (msg.parts ??= []);
              const prev = parts[parts.length - 1];
              if (prev && prev.type === 'text') prev.text = `${prev.text}\n\n${block.text}`;
              else parts.push({ type: 'text', text: block.text });
            }
          } else if (block?.type === 'reasoning' && typeof block.text === 'string') {
            reply.thinking.push(block.text);
          } else if (block?.type === 'tool') {
            const status = block.state?.status;
            const tc: ToolCallBlock = {
              id: String(block.id ?? `${row.id}-${msg.toolCalls?.length ?? 0}`),
              name: String(block.name ?? 'tool'),
              input: block.state?.input ?? {},
              output: contentText(block.state?.content) || errorText(block.state?.error),
              status: status === 'error' ? 'error' : status === 'completed' ? 'done' : 'running',
            };
            (msg.toolCalls ??= []).push(tc);
            (msg.parts ??= []).push({ type: 'tool', toolId: tc.id });
          }
        }
      }
    }
    closeReply();
    return messages;
  });
}
