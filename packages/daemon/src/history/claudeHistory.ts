import { stripSideReports } from '../delegation/sideContext.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, MessagePart, ToolCallBlock } from '@tillr/shared';
import { parseStopHookUsage } from '../usageLine.js';
import { claudeContextTokens } from '../adapters/streamJsonProcess.js';
import { classifyAutomated, isReviewerPrompt, type AutomationContext, type AutomationSignals } from './automation.js';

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

interface ClaudeSummaryCacheEntry {
  mtimeMs: number;
  size: number;
  summary: Omit<ConversationSummary, 'running'> | null;
  signals: AutomationSignals;
}

const claudeSummaryCache = new Map<string, ClaudeSummaryCacheEntry>();

function summarizeClaudeTranscript(
  id: string,
  raw: string,
  mtimeIso: string,
): { summary: Omit<ConversationSummary, 'running'>; signals: AutomationSignals } | null {
  const rawLines = raw.split(/\r?\n/);

  let firstTitle = '';
  let firstText = '';
  let entrypoint: string | undefined;
  let firstTimestamp: string | undefined;
  let cwd = '';
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    if (firstTitle && !line.includes('cwd')) continue;
    if (cwd && !line.includes('user')) continue;
    try {
      const l = JSON.parse(line);
      if (!l || typeof l !== 'object') continue;
      if (l.isMeta || l.isSidechain) continue;
      if (typeof l.cwd === 'string' && !cwd) cwd = l.cwd;
      if (!firstTitle && l.type === 'user' && l.message && typeof l.message === 'object') {
        const text = extractUserText((l.message as Record<string, unknown>).content);
        if (text.trim()) {
          firstTitle = truncateTitle(text);
          firstText = text;
          if (typeof l.entrypoint === 'string') entrypoint = l.entrypoint;
          if (typeof l.timestamp === 'string') firstTimestamp = l.timestamp;
        }
      }
      if (firstTitle && cwd) break;
    } catch {
      // Skip malformed/truncated lines safely.
    }
  }

  if (!firstTitle) return null;
  // OpenCode's claude-agent provider writes a Claude transcript for each of its sessions. The same
  // chat is already listed as an OpenCode conversation, so the mirror would only be a duplicate.
  if (entrypoint === 'opencode') return null;
  // Skip utility /usage polling sessions saved by older claude --print /usage calls
  if (
    firstTitle.startsWith('<command-name>/usage</command-name>') ||
    firstTitle.startsWith('<command-name>/') ||
    firstTitle.toLowerCase() === 'usage' ||
    firstTitle.toLowerCase() === '/usage'
  ) {
    return null;
  }

  let lastTimestamp = mtimeIso;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const line = rawLines[i].trim();
    if (!line || !line.includes('timestamp')) continue;
    try {
      const l = JSON.parse(line);
      if (!l || typeof l !== 'object') continue;
      if (l.isMeta || l.isSidechain) continue;
      if (typeof l.timestamp === 'string') {
        lastTimestamp = l.timestamp;
        break;
      }
    } catch {
      // Skip malformed/truncated lines safely.
    }
  }

  return {
    summary: { id, agent: 'claude', title: firstTitle, cwd, updatedAt: lastTimestamp },
    signals: { reviewerPrompt: isReviewerPrompt(firstText), entrypoint, firstTimestamp },
  };
}

export async function listClaudeConversations(
  claudeProjectsDir: string = defaultClaudeProjectsDir(),
  activeIds: Set<string> = new Set(),
  automation?: AutomationContext,
): Promise<ConversationSummary[]> {
  let projectDirs;
  try {
    projectDirs = await fs.readdir(claudeProjectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const seenPaths = new Set<string>();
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
        const stat = await fs.stat(filePath);
        seenPaths.add(filePath);

        const cached = claudeSummaryCache.get(filePath);
        let summary: Omit<ConversationSummary, 'running'> | null;
        let signals: AutomationSignals;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          summary = cached.summary;
          signals = cached.signals;
        } else {
          const raw = await fs.readFile(filePath, 'utf8');
          const parsed = summarizeClaudeTranscript(id, raw, stat.mtime.toISOString());
          summary = parsed?.summary ?? null;
          signals = parsed?.signals ?? { reviewerPrompt: false };
          claudeSummaryCache.set(filePath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            summary,
            signals,
          });
        }

        if (summary) {
          const automated =
            automation !== undefined &&
            classifyAutomated({ agent: 'claude', id, cwd: summary.cwd, signals }, automation);
          summaries.push({
            ...summary,
            running: activeIds.has(id),
            ...(automated ? { automated: true } : {}),
          });
        }
      } catch {
        // Ignore unreadable file.
      }
    }
  }

  const prefix = claudeProjectsDir.endsWith(path.sep)
    ? claudeProjectsDir
    : claudeProjectsDir + path.sep;
  for (const key of claudeSummaryCache.keys()) {
    if (key.startsWith(prefix) && !seenPaths.has(key)) {
      claudeSummaryCache.delete(key);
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

export interface ClaudeResumePoint {
  messageId: string | null;
  firstPrompt: boolean;
}

function realClaudeUserPrompt(item: Record<string, unknown>): string | null {
  if (
    item.type !== 'user' || item.isMeta || item.isSidechain || item.isCompactSummary ||
    item.isSummary || isTaskNotification(item)
  ) return null;
  const message = item.message as Record<string, unknown> | undefined;
  if (!message) return null;
  const content = message.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === 'object')
          .filter((block) => block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text as string)
          .join('\n')
      : '';
  if (!text.trim() || /^<(?:summary|system-reminder)>/i.test(text.trim())) return null;
  return stripSideReports(text);
}

/** Resolves a real user prompt by text and its occurrence order in Claude's own transcript. */
export async function findClaudeResumeMessageId(
  id: string,
  conversationPrompts: string[],
  targetPromptIndex: number,
  claudeProjectsDir: string = defaultClaudeProjectsDir(),
): Promise<ClaudeResumePoint | null> {
  const filePath = await findClaudeTranscript(id, claudeProjectsDir);
  if (!filePath || targetPromptIndex < 0 || targetPromptIndex >= conversationPrompts.length) return null;
  const lines = parseJsonLines(await fs.readFile(filePath, 'utf8'));
  let cursor = 0;
  let targetLineIndex = -1;
  for (let promptIndex = 0; promptIndex <= targetPromptIndex; promptIndex++) {
    const expected = conversationPrompts[promptIndex];
    if (!expected) continue;
    let match = -1;
    for (let i = cursor; i < lines.length; i++) {
      if (realClaudeUserPrompt(lines[i]) === expected) {
        match = i;
        break;
      }
    }
    if (match < 0) return null;
    if (promptIndex === targetPromptIndex) targetLineIndex = match;
    cursor = match + 1;
  }
  if (targetLineIndex < 0) return null;
  let messageId: string | null = null;
  for (let i = targetLineIndex - 1; i >= 0; i--) {
    if (typeof lines[i].uuid === 'string') {
      messageId = lines[i].uuid as string;
      break;
    }
  }
  const firstPrompt = !lines.slice(0, targetLineIndex).some((item) => realClaudeUserPrompt(item) !== null);
  return { messageId, firstPrompt };
}

/** Background-task reports are stored as user messages, but the user never wrote them. */
function isTaskNotification(item: Record<string, unknown>): boolean {
  const origin = item.origin as { kind?: unknown } | null | undefined;
  return origin?.kind === 'task-notification';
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
    if (item.isMeta || item.isSidechain || isTaskNotification(item)) continue;
    if (item.type === 'attachment') {
      const att = item.attachment as Record<string, unknown> | undefined;
      const usage =
        att?.type === 'hook_system_message' ? parseStopHookUsage(att.content) : undefined;
      const last = messages[messages.length - 1];
      if (usage && last?.role === 'assistant') last.usage = usage;
      continue;
    }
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
      const parts: MessagePart[] = [];
      const ctxTokens = claudeContextTokens(msg.usage);
      const parentToolUseId =
        typeof item.parent_tool_use_id === 'string' && item.parent_tool_use_id.trim()
          ? item.parent_tool_use_id
          : undefined;

      if (typeof content === 'string') {
        textParts.push(content);
        if (content.trim()) parts.push({ type: 'text', text: content });
      } else if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
            if (block.text.trim()) {
              const prevPart = parts[parts.length - 1];
              if (prevPart && prevPart.type === 'text') {
                prevPart.text = `${prevPart.text}\n\n${block.text}`;
              } else {
                parts.push({ type: 'text', text: block.text });
              }
            }
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            thinkingParts.push(block.thinking);
          } else if (block.type === 'tool_use') {
            const tcId = String(block.id ?? `tu-${i}-${toolCalls.length}`);
            const tc: ToolCallBlock = {
              id: tcId,
              name: String(block.name ?? 'tool'),
              input: block.input ?? {},
              status: 'done',
              ...(parentToolUseId ? { parentToolUseId } : {}),
            };
            toolCalls.push(tc);
            toolMap.set(tcId, tc);
            parts.push({ type: 'tool', toolId: tcId });
          }
        }
      }

      if (textParts.length > 0 || thinkingParts.length > 0 || toolCalls.length > 0) {
        messages.push({
          id: `claude-a-${i}`,
          role: 'assistant',
          text: textParts.join('\n\n'),
          thinking: thinkingParts.length > 0 ? thinkingParts.join('\n\n') : undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          parts: parts.length > 0 ? parts : undefined,
          ...(ctxTokens ? { contextTokens: ctxTokens } : {}),
          createdAt,
        });
      }
    }
  }

  return messages;
}
