import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, MessagePart, ToolCallBlock } from '@shellgui/shared';
import { isValidConversationId } from './agyHistory.js';

const LIST_LIMIT = 200;

export function defaultCodexSessionsDir(): string {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  return path.join(codexHome, 'sessions');
}

function truncateTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? clean.slice(0, 77) + '...' : clean;
}

function toIso(value: unknown, fallbackMs: number): string {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  const date = new Date(fallbackMs);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const b = block as Record<string, unknown>;
      return typeof b.text === 'string' ? b.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function idFromFilename(filePath: string): string {
  const base = path.basename(filePath, '.jsonl');
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  return uuidMatch ? uuidMatch[1] : base;
}

async function collectJsonlFiles(dir: string): Promise<Array<{ file: string; mtimeMs: number }>> {
  const results: Array<{ file: string; mtimeMs: number }> = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fs.stat(full);
          results.push({ file: full, mtimeMs: stat.mtimeMs });
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  }
  return results;
}

function parseJsonLines(raw: string): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Skip malformed JSONL lines.
    }
  }
  return out;
}

function summarizeSessionFile(
  file: string,
  mtimeMs: number,
  raw: string,
  activeIds: Set<string>,
): ConversationSummary | null {
  let id = idFromFilename(file);
  let cwd = '';
  let title = '';
  let updatedAt = toIso(undefined, mtimeMs);

  for (const entry of parseJsonLines(raw)) {
    if (typeof entry.timestamp === 'string') {
      const ts = Date.parse(entry.timestamp);
      if (!Number.isNaN(ts)) updatedAt = new Date(ts).toISOString();
    }
    const payload = entry.payload as Record<string, any> | undefined;
    if (!payload || typeof payload !== 'object') continue;

    if (entry.type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id) id = payload.id;
      if (typeof payload.cwd === 'string') cwd = payload.cwd;
      continue;
    }
    if (!title && entry.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
      title = truncateTitle(payload.message);
      continue;
    }
    if (!title && entry.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const text = extractTextContent(payload.content).trim();
      if (text && !text.startsWith('<environment_context>')) {
        title = truncateTitle(text);
      }
    }
  }

  if (!isValidConversationId(id)) return null;
  return {
    id,
    agent: 'codex',
    title: title || 'Untitled',
    cwd,
    updatedAt,
    running: activeIds.has(id),
  };
}

export async function listCodexConversations(
  sessionsDir: string = defaultCodexSessionsDir(),
  activeIds: Set<string> = new Set(),
): Promise<ConversationSummary[]> {
  const files = await collectJsonlFiles(sessionsDir);
  if (files.length === 0) return [];
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const summaries: ConversationSummary[] = [];
  for (const { file, mtimeMs } of files.slice(0, LIST_LIMIT)) {
    try {
      const raw = await fs.readFile(file, 'utf8');
      const summary = summarizeSessionFile(file, mtimeMs, raw, activeIds);
      if (summary) summaries.push(summary);
    } catch {
      // Skip unreadable session files.
    }
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function findSessionFile(sessionsDir: string, id: string): Promise<string | null> {
  const files = await collectJsonlFiles(sessionsDir);
  const exact = files.find(
    ({ file }) =>
      path.basename(file) === `${id}.jsonl` || path.basename(file).endsWith(`-${id}.jsonl`),
  );
  if (exact) return exact.file;
  for (const { file } of files) {
    try {
      const handle = await fs.open(file, 'r');
      let bytesRead = 0;
      const buf = Buffer.alloc(4096);
      try {
        ({ bytesRead } = await handle.read(buf, 0, buf.length, 0));
      } finally {
        await handle.close();
      }
      const firstLine = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0];
      if (!firstLine) continue;
      const meta = JSON.parse(firstLine) as { type?: string; payload?: { id?: string } };
      if (meta.type === 'session_meta' && meta.payload?.id === id) return file;
    } catch {
      // Ignore unreadable files.
    }
  }
  return null;
}

export async function readCodexConversation(
  id: string,
  sessionsDir: string = defaultCodexSessionsDir(),
): Promise<ChatMessage[]> {
  if (!isValidConversationId(id)) return [];
  const file = await findSessionFile(sessionsDir, id);
  if (!file) return [];
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }

  const lines = parseJsonLines(raw);
  const messages: ChatMessage[] = [];
  const toolById = new Map<string, ToolCallBlock>();
  let assistant: ChatMessage | null = null;
  let assistantTexts: string[] = [];
  let assistantThinking: string[] = [];
  let sawResponseMessage = false;

  const ensureAssistant = (createdAt: string, seq: number): ChatMessage => {
    if (!assistant) {
      assistant = {
        id: `codex-a-${id}-${seq}`,
        role: 'assistant',
        text: '',
        createdAt,
      };
      assistantTexts = [];
      assistantThinking = [];
    }
    return assistant;
  };

  const closeAssistant = () => {
    if (!assistant) return;
    assistant.text = assistantTexts.join('\n\n');
    if (assistantThinking.length > 0) assistant.thinking = assistantThinking.join('\n\n');
    if (assistant.text || assistant.thinking || (assistant.toolCalls && assistant.toolCalls.length > 0)) {
      messages.push(assistant);
    }
    assistant = null;
    assistantTexts = [];
    assistantThinking = [];
  };

  lines.forEach((entry, idx) => {
    const payload = entry.payload as Record<string, any> | undefined;
    if (!payload || typeof payload !== 'object') return;
    const createdAt = toIso(entry.timestamp, Date.now());

    if (entry.type === 'response_item') {
      if (payload.type === 'message' && payload.role === 'user') {
        const text = extractTextContent(payload.content).trim();
        if (!text || text.startsWith('<environment_context>')) return;
        sawResponseMessage = true;
        closeAssistant();
        messages.push({ id: `codex-u-${id}-${idx}`, role: 'user', text, createdAt });
      } else if (payload.type === 'message' && payload.role === 'assistant') {
        const text = extractTextContent(payload.content).trim();
        if (!text) return;
        sawResponseMessage = true;
        const msg = ensureAssistant(createdAt, idx);
        assistantTexts.push(text);
        const parts: MessagePart[] = (msg.parts ??= []);
        const prev = parts[parts.length - 1];
        if (prev && prev.type === 'text') prev.text = `${prev.text}\n\n${text}`;
        else parts.push({ type: 'text', text });
      } else if (payload.type === 'reasoning') {
        const summary = Array.isArray(payload.summary)
          ? payload.summary
              .map((s: any) => (typeof s === 'string' ? s : typeof s?.text === 'string' ? s.text : ''))
              .filter(Boolean)
              .join('\n')
          : '';
        if (summary) {
          ensureAssistant(createdAt, idx);
          assistantThinking.push(summary);
        }
      } else if (
        payload.type === 'function_call' ||
        payload.type === 'custom_tool_call' ||
        payload.type === 'local_shell_call'
      ) {
        const msg = ensureAssistant(createdAt, idx);
        const callId = String(payload.call_id ?? payload.id ?? `codex-call-${idx}`);
        let input: unknown = payload.arguments ?? payload.action ?? payload.input ?? {};
        if (typeof input === 'string') {
          try {
            input = JSON.parse(input);
          } catch {
            // Keep raw string input.
          }
        }
        const tc: ToolCallBlock = {
          id: callId,
          name: String(payload.name ?? payload.type),
          input,
          status: 'done',
        };
        toolById.set(callId, tc);
        (msg.toolCalls ??= []).push(tc);
        (msg.parts ??= []).push({ type: 'tool', toolId: callId });
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const callId = String(payload.call_id ?? '');
        const tc = toolById.get(callId);
        if (tc) {
          tc.output = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
        }
      }
    }
  });
  closeAssistant();

  if (!sawResponseMessage) {
    lines.forEach((entry, idx) => {
      const payload = entry.payload as Record<string, any> | undefined;
      if (!payload || entry.type !== 'event_msg') return;
      const createdAt = toIso(entry.timestamp, Date.now());
      if (payload.type === 'user_message' && typeof payload.message === 'string') {
        messages.push({ id: `codex-u-${id}-${idx}`, role: 'user', text: payload.message, createdAt });
      } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        messages.push({ id: `codex-a-${id}-${idx}`, role: 'assistant', text: payload.message, createdAt });
      }
    });
  }

  return messages;
}
