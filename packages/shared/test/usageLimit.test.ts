import { describe, expect, it } from 'vitest';
import { looksLikeUsageLimit } from '../src/index.js';

describe('looksLikeUsageLimit', () => {
  it('matches the short limit replies of the CLIs only', () => {
    expect(looksLikeUsageLimit('Claude AI usage limit reached|1765900800')).toBe(true);
    expect(looksLikeUsageLimit("You've hit your limit · resets 3pm")).toBe(true);
    expect(looksLikeUsageLimit('[Error: RESOURCE_EXHAUSTED: quota]')).toBe(true);
    expect(looksLikeUsageLimit('Fixed the limit check in parser.rs')).toBe(false);
    expect(looksLikeUsageLimit('Added a rate limit to the API client.')).toBe(false);
    const longReply = `It matches phrases like "usage limit" and "rate limit". ${'More explanation. '.repeat(30)}`;
    expect(looksLikeUsageLimit(longReply)).toBe(false);
  });
});
