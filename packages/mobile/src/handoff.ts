import type { AgentType, ChatMessage } from '@shellgui/shared';

/** Max transcript size carried over in a handoff; older messages are dropped first. */
export const HANDOFF_MAX_TRANSCRIPT_CHARS = 60_000;

/** The agent backed by the other subscription (used to continue a chat when one runs out). */
export function otherAgent(agent: AgentType): AgentType {
  return agent === 'claude' ? 'agy' : 'claude';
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

export function formatTranscript(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.text.trim())
    .map((m) => `## ${m.role === 'user' ? 'User' : 'Assistant'}\n\n${m.text.trim()}`)
    .join('\n\n---\n\n');
}

/** First message of a session that continues a chat started with another agent. */
export function buildHandoffPrompt(from: AgentType, cwd: string, transcript: string, next = ''): string {
  const chars = Array.from(transcript);
  const truncated = chars.length > HANDOFF_MAX_TRANSCRIPT_CHARS;
  const body = truncated ? chars.slice(chars.length - HANDOFF_MAX_TRANSCRIPT_CHARS).join('') : transcript;
  let out =
    `[Handoff] This conversation was started with another coding agent (${from}) in \`${cwd}\`, ` +
    'which ran out of usage/credits. Continue it from where it stopped. The transcript is ' +
    'below; any file changes it mentions are already on disk, so check the current state ' +
    'of the repository instead of redoing work.\n';
  if (truncated) out += '(Older messages were omitted to fit; only the most recent part is shown.)\n';
  out += `\n<previous_conversation>\n${body}\n</previous_conversation>\n\n`;
  out += next.trim()
    ? `My next request:\n\n${next.trim()}`
    : 'Briefly confirm what was being done and what is left, then continue the unfinished ' +
      'task. If nothing is left, wait for my next request.';
  return out;
}
