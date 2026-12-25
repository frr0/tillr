import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, ConversationSummary, MessagePart, ToolCallBlock } from '@tillr/shared';
import { classifyAutomated, isReviewerPrompt, type AutomationContext, type AutomationSignals } from './automation.js';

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

function inferCwdFromRawTranscript(
  raw: string,
  projectsRoot?: string,
  generalDir?: string,
): string {
  if (!projectsRoot) return '';
  const isWinRoot = /^[A-Za-z]:[\\/]|^\\\\/.test(projectsRoot);
  const p = isWinRoot ? path.win32 : path.posix;
  const root = projectsRoot.replace(/[\\/]+$/, '');
  const rootVariants = new Set([root]);
  const rootJson = JSON.stringify(root).slice(1, -1);
  if (rootJson !== root) rootVariants.add(rootJson);
  const sepPattern = isWinRoot ? '(?:\\\\\\\\|\\\\|/)' : '/';
  const counts = new Map<string, number>();
  for (const variant of rootVariants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`${escaped}${sepPattern}([a-zA-Z0-9._-]+)`, 'g');
    for (const m of raw.matchAll(regex)) {
      const project = m[1];
      counts.set(project, (counts.get(project) ?? 0) + 1);
    }
  }
  // Most-mentioned folder wins; the General folder competes like any project.
  let best = '';
  let bestCount = 0;
  for (const [proj, count] of counts) {
    if (count > bestCount) {
      best = proj;
      bestCount = count;
    }
  }
  if (generalDir) {
    const generalJson = JSON.stringify(generalDir).slice(1, -1);
    const generalCount = Math.max(
      raw.split(generalDir).length - 1,
      generalJson !== generalDir ? raw.split(generalJson).length - 1 : 0,
    );
    if (generalCount > bestCount) return generalDir;
  }
  return best ? p.join(root, best) : '';
}

interface AgySummaryCacheEntry {
  mtimeMs: number;
  size: number;
  projectsRoot: string;
  generalDir?: string;
  summary: Omit<ConversationSummary, 'running'> | null;
  signals: AutomationSignals;
}

const agySummaryCache = new Map<string, AgySummaryCacheEntry>();

function summarizeAgyTranscript(
  id: string,
  raw: string,
  mtimeIso: string,
  projectsRoot?: string,
  generalDir?: string,
): { summary: Omit<ConversationSummary, 'running'>; signals: AutomationSignals } | null {
  const rawLines = raw.split(/\r?\n/);

  let firstUserText = '';
  let firstUser: Record<string, unknown> | null = null;
  let firstUserTitle = '';
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line || !line.includes('USER_INPUT')) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.type === 'USER_INPUT' &&
        typeof parsed.content === 'string'
      ) {
        const cleaned = cleanAgyUserContent(parsed.content);
        if (cleaned.length > 0) {
          firstUser = parsed as Record<string, unknown>;
          firstUserText = cleaned;
          firstUserTitle = truncateTitle(cleaned);
          break;
        }
      }
    } catch {
      // Skip malformed or truncated lines safely.
    }
  }

  if (!firstUser) return null;

  let lastTimestamp = mtimeIso;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const line = rawLines[i].trim();
    if (!line || !line.includes('created_at')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.created_at === 'string') {
        lastTimestamp = parsed.created_at;
        break;
      }
    } catch {
      // Skip malformed or truncated lines safely.
    }
  }

  const cwd =
    (typeof firstUser.cwd === 'string' && firstUser.cwd) ||
    inferCwdFromRawTranscript(raw, projectsRoot, generalDir);

  return {
    summary: { id, agent: 'agy', title: firstUserTitle, cwd, updatedAt: lastTimestamp },
    signals: { reviewerPrompt: isReviewerPrompt(firstUserText) },
  };
}

export async function listAgyConversations(
  brainDir: string = defaultAgyBrainDir(),
  activeIds: Set<string> = new Set(),
  projectsRoot?: string,
  generalDir?: string,
  automation?: AutomationContext,
): Promise<ConversationSummary[]> {
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const normalizedRoot = projectsRoot ?? '';
  const seenPaths = new Set<string>();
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
      const stat = await fs.stat(transcriptPath);
      seenPaths.add(transcriptPath);

      const cached = agySummaryCache.get(transcriptPath);
      let summary: Omit<ConversationSummary, 'running'> | null;
      let signals: AutomationSignals;
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.projectsRoot === normalizedRoot &&
        cached.generalDir === generalDir
      ) {
        summary = cached.summary;
        signals = cached.signals;
      } else {
        const raw = await fs.readFile(transcriptPath, 'utf8');
        const parsed = summarizeAgyTranscript(
          entry.name,
          raw,
          stat.mtime.toISOString(),
          projectsRoot,
          generalDir,
        );
        summary = parsed?.summary ?? null;
        signals = parsed?.signals ?? { reviewerPrompt: false };
        agySummaryCache.set(transcriptPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          projectsRoot: normalizedRoot,
          generalDir,
          summary,
          signals,
        });
      }

      if (summary) {
        const automated =
          automation !== undefined &&
          classifyAutomated({ agent: 'agy', id: entry.name, cwd: summary.cwd, signals }, automation);
        summaries.push({
          ...summary,
          running: activeIds.has(entry.name),
          ...(automated ? { automated: true } : {}),
        });
      }
    } catch {
      // Directory without transcript or unreadable.
    }
  }

  const prefix = brainDir.endsWith(path.sep) ? brainDir : brainDir + path.sep;
  for (const key of agySummaryCache.keys()) {
    if (key.startsWith(prefix) && !seenPaths.has(key)) {
      agySummaryCache.delete(key);
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9._-]+$/;

export function isValidConversationId(id: string): boolean {
  return SAFE_CONVERSATION_ID.test(id) && !id.startsWith('-') && id !== '.' && !id.includes('..');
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
        currentAssistant.parts ??= [];
        const prevPart: MessagePart | undefined = currentAssistant.parts[currentAssistant.parts.length - 1];
        if (prevPart && prevPart.type === 'text') {
          prevPart.text = `${prevPart.text}\n\n${item.content}`;
        } else {
          currentAssistant.parts.push({ type: 'text', text: item.content });
        }
      }
      if (Array.isArray(item.tool_calls)) {
        currentAssistant.toolCalls ??= [];
        currentAssistant.parts ??= [];
        for (const tc of item.tool_calls as Record<string, unknown>[]) {
          const tcId = String(tc.id ?? `tc-${i}-${currentAssistant.toolCalls.length}`);
          const block: ToolCallBlock = {
            id: tcId,
            name: String(tc.name ?? 'tool'),
            input: tc.args ?? tc.arguments ?? tc.input ?? {},
            status: 'done',
          };
          currentAssistant.toolCalls.push(block);
          currentAssistant.parts.push({ type: 'tool', toolId: tcId });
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
