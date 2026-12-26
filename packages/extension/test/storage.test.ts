import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadLocalChats, rememberChat } from '../src/storage';
import { fakeChrome } from './fakes';

afterEach(() => vi.unstubAllGlobals());

describe('local chats', () => {
  const chat = (conversationId: string, agent: 'native' | 'claude' | 'copilot' = 'native') => ({
    agent, conversationId, cwd: '/p', title: conversationId,
  });

  it('keeps the 50 latest, one per agent and conversation, only for unlisted agents', async () => {
    fakeChrome();
    await Promise.all(Array.from({ length: 55 }, (_, i) => rememberChat(chat(`n${i}`))));
    await rememberChat(chat('n10'));
    await rememberChat(chat('n10', 'copilot'));
    await rememberChat(chat('c', 'claude'));
    const list = await loadLocalChats();
    expect(list).toHaveLength(50);
    expect(list.slice(0, 2).map((c) => `${c.agent}:${c.conversationId}`)).toEqual(['copilot:n10', 'native:n10']);
    expect(list.filter((c) => c.conversationId === 'n10')).toHaveLength(2);
    expect(list.some((c) => c.agent === 'claude')).toBe(false);
  });
});
