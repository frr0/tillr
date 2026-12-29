import type { AgentType, ChatMessage } from '@tillr/shared';
import { AGENT_ORDER } from './agents';

/** Every harness except the current one, in display order (agy, claude, opencode, codex, copilot, kimi, grok, mistral, native). */
export function handoffTargets(agent: AgentType): AgentType[] {
  return AGENT_ORDER.filter((candidate) => candidate !== agent);
}

const LIMIT_NEEDLES = [
  'usage limit',
  'hit your limit',
  'limit reached',
  'quota exceeded',
  'exceeded your current quota',
  'resource_exhausted',
  'resource exhausted',
  'credit balance is too low',
  'out of credits',
  'insufficient credits',
  'limit will reset',
  'limit resets',
];

/**
 * Limit errors from the CLIs are a line or two; longer replies are normal answers that
 * merely talk about limits (e.g. while working on this very feature).
 */
const USAGE_LIMIT_MAX_CHARS = 400;

/** Heuristic match for the "out of quota / credits" replies of the Claude and agy CLIs. */
export function looksLikeUsageLimit(text: string): boolean {
  const trimmed = text.trim();
  if (Array.from(trimmed).length > USAGE_LIMIT_MAX_CHARS) return false;
  const t = trimmed.toLowerCase();
  return LIMIT_NEEDLES.some((needle) => t.includes(needle));
}

/** True when the last non-empty assistant reply looks like a usage-limit error. */
export function lastReplyHitUsageLimit(messages: ChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.text.trim()) return looksLikeUsageLimit(m.text);
  }
  return false;
}

/** Caps for the compact handoff context (chars). Keeps the new session cheap to start. */
export const HANDOFF_MAX_REQUEST_CHARS = 2_000;
export const HANDOFF_MAX_REPLY_CHARS = 4_000;

function head(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join('')}\n[...truncated]` : text;
}

function tail(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `[...truncated]\n${chars.slice(chars.length - max).join('')}` : text;
}

const REQUEST_HEADING = '## Last user request\n\n';
const REPLY_HEADING = '## Last assistant reply\n\n';

export interface HandoffSections {
  request?: string;
  reply?: string;
}

/**
 * Splits a context built by {@link buildHandoffContext} into its two sections for display.
 * Only the known top-level headings are recognised (first reply heading after the request),
 * so headings inside the reply stay part of the reply. Returns null for unknown text.
 */
export function parseHandoffContext(context: string): HandoffSections | null {
  let request: string | undefined;
  let reply: string | undefined;
  let rest = context;
  if (rest.startsWith(REQUEST_HEADING)) {
    rest = rest.slice(REQUEST_HEADING.length);
    const sep = `\n\n${REPLY_HEADING}`;
    const at = rest.indexOf(sep);
    if (at === -1) {
      request = rest;
      rest = '';
    } else {
      request = rest.slice(0, at);
      rest = rest.slice(at + sep.length);
      reply = rest;
    }
  } else if (rest.startsWith(REPLY_HEADING)) {
    reply = rest.slice(REPLY_HEADING.length);
  } else {
    return null;
  }
  return { request, reply };
}

/**
 * Compact context for a handoff: only the last user request and the last meaningful
 * assistant reply (usage-limit errors skipped). The repo state (git) carries the rest.
 */
export function buildHandoffContext(messages: ChatMessage[]): string {
  const texts = (role: ChatMessage['role']) =>
    messages
      .filter((m) => m.role === role)
      .map((m) => m.text.trim())
      .filter(Boolean)
      .reverse();
  const request = texts('user')[0] ?? '';
  const reply = texts('assistant').find((t) => !looksLikeUsageLimit(t)) ?? '';
  const parts: string[] = [];
  if (request) parts.push(`${REQUEST_HEADING}${head(request, HANDOFF_MAX_REQUEST_CHARS)}`);
  if (reply) parts.push(`${REPLY_HEADING}${tail(reply, HANDOFF_MAX_REPLY_CHARS)}`);
  return parts.join('\n\n');
}

/** First message of a session that continues a chat started with another agent. */
export function buildHandoffPrompt(from: AgentType, cwd: string, context: string, next = ''): string {
  let out =
    `[Handoff] This conversation was started with another coding agent (${from}) in \`${cwd}\`, ` +
    'which ran out of usage/credits. Only the last exchange is included below to save tokens. ' +
    'Any file changes are already on disk: rebuild the rest of the context from the repository ' +
    '(`git status`, `git diff`, `git log -5 --oneline`) instead of redoing work.\n';
  out += `\n<previous_conversation>\n${context}\n</previous_conversation>\n\n`;
  out += next.trim()
    ? `My next request:\n\n${next.trim()}`
    : 'Briefly confirm what was being done and what is left, then continue the unfinished ' +
      'task. If nothing is left, wait for my next request.';
  return out;
}

/** Context percentage label for a daemon `handoff_suggested` event. */
export function handoffSuggestionText(reason: 'context' | 'agent', contextPct?: number): string {
  if (reason === 'context') {
    return typeof contextPct === 'number'
      ? `Context ${Math.round(contextPct)}% — continue in a fresh chat?`
      : 'Context is getting large — continue in a fresh chat?';
  }
  return 'The agent proposes handing off to a fresh chat.';
}
