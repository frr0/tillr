import { describe, expect, it } from 'vitest';
import { AGENTS, buildSessionRequest } from '../src/session';

describe('buildSessionRequest', () => {
  it('covers all nine agents', () => {
    expect([...AGENTS].sort()).toEqual(['agy', 'claude', 'codex', 'copilot', 'grok', 'kimi', 'mistral', 'native', 'opencode']);
  });

  it.each(['claude', 'native'] as const)('runs %s in normal mode with approvals required', (agent) => {
    const req = buildSessionRequest({ agent, cwd: '/p' });
    expect(req.requireApprovals).toBe(true);
    expect(req).not.toHaveProperty('browserTools');
    expect(req).not.toHaveProperty('permissionMode');
    expect(buildSessionRequest({ agent, cwd: '/p', browser: true }).browserTools).toBe(true);
    expect(buildSessionRequest({ agent, cwd: '/p', browser: true, conversationId: 'c1' })).not.toHaveProperty('browserTools');
  });

  it.each(['agy', 'codex', 'opencode', 'copilot', 'kimi', 'grok', 'mistral'] as const)('runs %s read-only', (agent) => {
    for (const conversationId of [undefined, 'c1']) {
      const req = buildSessionRequest({ agent, cwd: '/p', conversationId, browser: true });
      expect(req.permissionMode).toBe('plan');
      expect(req.requireApprovals).toBe(true);
      expect(req).not.toHaveProperty('browserTools');
    }
  });

  it('sends the billing mode for native only', () => {
    expect(buildSessionRequest({ agent: 'native', cwd: '/p', billingMode: 'local' }).billingMode).toBe('local');
    expect(buildSessionRequest({ agent: 'claude', cwd: '/p', billingMode: 'local' })).not.toHaveProperty('billingMode');
  });
});
