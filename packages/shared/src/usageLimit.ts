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
