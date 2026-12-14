import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, ToolCallBlock } from '@shellgui/shared';

export function defaultAgyBrainDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function truncateTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? clean.slice(0, 77) + '...' : clean;
}

export function cleanAgyUserContent(raw: string): string {
  const matches = [...raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)];
  if (matches.length > 0) {
    return matches
      .map((m) => m[1].trim())
      .filter(Boolean)
      .join('\n\n');
  }
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .replace(/The following is a <SYSTEM_MESSAGE>[^\n]*\n?/g, '')
    .trim();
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
      // Skip malformed or truncated lines safely.
    }
  }
  return items;
}

function inferCwdFromRawTranscript(raw: string, projectsRoot?: string): string {
  if (!projectsRoot) return '';
  const root = projectsRoot.replace(/\/+$/, '');
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`${escaped}/([a-zA-Z0-9._-]+)`, 'g');
  const counts = new Map<string, number>();
  for (const m of raw.matchAll(regex)) {
    const project = m[1];
    counts.set(project, (counts.get(project) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [proj, count] of counts) {
    if (count > bestCount) {
      best = proj;
      bestCount = count;
    }
  }
  return best ? `${root}/${best}` : '';
}

export async function listAgyConversations(
  brainDir: string = defaultAgyBrainDir(),
  activeIds: Set<string> = new Set(),
  projectsRoot?: string,
): Promise<ConversationSummary[]> {
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: ConversationSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transcriptPath = path.join(
      brainDir,
      entry.name,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    try {
      const [stat, raw] = await Promise.all([
        fs.stat(transcriptPath),
        fs.readFile(transcriptPath, 'utf8'),
      ]);
      const lines = parseJsonLines(raw);
      const firstUser = lines.find(
        (l) =>
          l.type === 'USER_INPUT' &&
          typeof l.content === 'string' &&
          cleanAgyUserContent(l.content).length > 0,
      );
      if (!firstUser) continue;

      const lastTimestamp =
        [...lines].reverse().find((l) => typeof l.created_at === 'string')?.created_at ??
        stat.mtime.toISOString();

      const cwd =
        (typeof firstUser.cwd === 'string' && firstUser.cwd) ||
        inferCwdFromRawTranscript(raw, projectsRoot);

      summaries.push({
        id: entry.name,
        agent: 'agy',
        title: truncateTitle(cleanAgyUserContent(String(firstUser.content))),
        cwd,
        updatedAt: String(lastTimestamp),
        running: activeIds.has(entry.name),
      });
    } catch {
      // Directory without transcript or unreadable.
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9._-]+$/;

export function isValidConversationId(id: string): boolean {
  return SAFE_CONVERSATION_ID.test(id) && id !== '.' && !id.includes('..');
}

export async function readAgyConversation(
  id: string,
  brainDir: string = defaultAgyBrainDir(),
): Promise<ChatMessage[]> {
  if (!isValidConversationId(id)) return [];
  const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
  let raw: string;
  try {
    raw = await fs.readFile(transcriptPath, 'utf8');
  } catch {
    return [];
  }

  const lines = parseJsonLines(raw);
  const messages: ChatMessage[] = [];
  let currentAssistant: ChatMessage | null = null;
  const toolMap = new Map<string, ToolCallBlock>();

  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    const type = item.type;
    const createdAt =
      typeof item.created_at === 'string' ? item.created_at : new Date(0).toISOString();

    if (type === 'USER_INPUT' && typeof item.content === 'string') {
      const cleaned = cleanAgyUserContent(item.content);
      if (!cleaned) continue;
      currentAssistant = null;
      messages.push({
        id: `agy-u-${i}`,
        role: 'user',
        text: cleaned,
        createdAt,
      });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (!currentAssistant) {
        currentAssistant = {
          id: `agy-a-${i}`,
          role: 'assistant',
          text: '',
          createdAt,
        };
        messages.push(currentAssistant);
      }
      if (typeof item.thinking === 'string' && item.thinking.trim()) {
        currentAssistant.thinking = currentAssistant.thinking
          ? `${currentAssistant.thinking}\n\n${item.thinking}`
          : item.thinking;
      }
      if (typeof item.content === 'string' && item.content) {
        currentAssistant.text = currentAssistant.text
          ? `${currentAssistant.text}\n\n${item.content}`
          : item.content;
      }
      if (Array.isArray(item.tool_calls)) {
        currentAssistant.toolCalls ??= [];
        for (const tc of item.tool_calls as Record<string, unknown>[]) {
          const tcId = String(tc.id ?? `tc-${i}-${currentAssistant.toolCalls.length}`);
          const block: ToolCallBlock = {
            id: tcId,
            name: String(tc.name ?? 'tool'),
            input: tc.args ?? tc.arguments ?? tc.input ?? {},
            status: 'done',
          };
          currentAssistant.toolCalls.push(block);
          toolMap.set(tcId, block);
        }
      }
      continue;
    }

    if (type === 'GENERIC' && typeof item.content === 'string') {
      const tcId = typeof item.tool_call_id === 'string' ? item.tool_call_id : undefined;
      const target =
        (tcId ? toolMap.get(tcId) : undefined) ??
        currentAssistant?.toolCalls?.find((tc) => tc.output === undefined) ??
        currentAssistant?.toolCalls?.[currentAssistant.toolCalls.length - 1];
      if (target) {
        target.output = item.content;
        target.status = item.exit_code && Number(item.exit_code) !== 0 ? 'error' : 'done';
      }
    }
  }

  return messages;
}
