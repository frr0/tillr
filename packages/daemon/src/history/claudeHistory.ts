import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, ToolCallBlock } from '@shellgui/shared';

export function defaultClaudeProjectsDir(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

function truncateTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? clean.slice(0, 77) + '...' : clean;
}

function parseJsonLines(raw: string): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        items.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip malformed/truncated lines safely.
    }
  }
  return items;
}

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content as Record<string, unknown>[]) {
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      }
    }
    return texts.join('\n');
  }
  return '';
}

function stringifyToolResult(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : JSON.stringify(c)))
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

export async function listClaudeConversations(
  claudeProjectsDir: string = defaultClaudeProjectsDir(),
  activeIds: Set<string> = new Set(),
): Promise<ConversationSummary[]> {
  let projectDirs;
  try {
    projectDirs = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: ConversationSummary[] = [];
  for (const proj of projectDirs) {
    if (!proj.isDirectory()) continue;
    const projPath = path.join(claudeProjectsDir, proj.name);
    let files;
    try {
      files = await fs.readdir(projPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const id = file.name.slice(0, -'.jsonl'.length);
      const filePath = path.join(projPath, file.name);
      try {
        const [stat, raw] = await Promise.all([fs.stat(filePath), fs.readFile(filePath, 'utf8')]);
        const lines = parseJsonLines(raw);
        let firstTitle = '';
        let cwd = '';
        let lastTimestamp = stat.mtime.toISOString();

        for (const l of lines) {
          if (l.isMeta || l.isSidechain) continue;
          if (typeof l.cwd === 'string' && !cwd) cwd = l.cwd;
          if (typeof l.timestamp === 'string') lastTimestamp = l.timestamp;
          if (!firstTitle && l.type === 'user' && l.message && typeof l.message === 'object') {
            const text = extractUserText((l.message as Record<string, unknown>).content);
            if (text.trim()) firstTitle = truncateTitle(text);
          }
        }

        if (!firstTitle) continue;
        // Skip utility /usage polling sessions saved by older claude --print /usage calls
        if (
          firstTitle.startsWith('<command-name>/usage</command-name>') ||
          firstTitle.startsWith('<command-name>/') ||
          firstTitle.toLowerCase() === 'usage' ||
          firstTitle.toLowerCase() === '/usage'
        ) {
          continue;
        }
        summaries.push({
          id,
          agent: 'claude',
          title: firstTitle,
          cwd,
          updatedAt: lastTimestamp,
          running: activeIds.has(id),
        });
      } catch {
        // Ignore unreadable file.
      }
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9._-]+$/;

async function findClaudeTranscript(
  id: string,
  claudeProjectsDir: string,
): Promise<string | null> {
  if (!SAFE_CONVERSATION_ID.test(id) || id === '.' || id.includes('..')) return null;
  let projectDirs;
  try {
    projectDirs = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const proj of projectDirs) {
    if (!proj.isDirectory()) continue;
    const candidate = path.join(claudeProjectsDir, proj.name, `${id}.jsonl`);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Not in this project directory.
    }
  }
  return null;
}

export async function readClaudeConversation(
  id: string,
  claudeProjectsDir: string = defaultClaudeProjectsDir(),
): Promise<ChatMessage[]> {
  const filePath = await findClaudeTranscript(id, claudeProjectsDir);
  if (!filePath) return [];

  const raw = await fs.readFile(filePath, 'utf8');
  const lines = parseJsonLines(raw);
  const messages: ChatMessage[] = [];
  const toolMap = new Map<string, ToolCallBlock>();

  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    if (item.isMeta || item.isSidechain) continue;
    const msg = item.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') continue;
    const createdAt =
      typeof item.timestamp === 'string' ? item.timestamp : new Date(0).toISOString();

    if (item.type === 'user') {
      const content = msg.content;
      if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (const block of content as Record<string, unknown>[]) {
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const target = toolMap.get(block.tool_use_id);
            if (target) {
              target.output = stringifyToolResult(block.content);
              target.status = block.is_error ? 'error' : 'done';
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          }
        }
        if (textParts.length > 0) {
          messages.push({
            id: `claude-u-${i}`,
            role: 'user',
            text: textParts.join('\n'),
            createdAt,
          });
        }
      } else if (typeof content === 'string' && content.trim()) {
        messages.push({
          id: `claude-u-${i}`,
          role: 'user',
          text: content,
          createdAt,
        });
      }
      continue;
    }

    if (item.type === 'assistant') {
      const content = msg.content;
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: ToolCallBlock[] = [];

      if (typeof content === 'string') {
        textParts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            thinkingParts.push(block.thinking);
          } else if (block.type === 'tool_use') {
            const tcId = String(block.id ?? `tu-${i}-${toolCalls.length}`);
            const tc: ToolCallBlock = {
              id: tcId,
              name: String(block.name ?? 'tool'),
              input: block.input ?? {},
              status: 'done',
            };
            toolCalls.push(tc);
            toolMap.set(tcId, tc);
          }
        }
      }

      if (textParts.length > 0 || thinkingParts.length > 0 || toolCalls.length > 0) {
        messages.push({
          id: `claude-a-${i}`,
          role: 'assistant',
          text: textParts.join('\n'),
          thinking: thinkingParts.length > 0 ? thinkingParts.join('\n\n') : undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          createdAt,
        });
      }
    }
  }

  return messages;
}
