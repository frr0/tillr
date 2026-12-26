import type { ConversationSummary } from '@tillr/shared';

type Splittable = Pick<ConversationSummary, 'id' | 'automated' | 'running' | 'runningSubagents' | 'backgroundTasks'>;

/**
 * Separates chats started by automation from the user's own. An automated chat that is running
 * or currently open stays in the normal list, so nothing in use is ever tucked away.
 */
export function splitAutomated<T extends Splittable>(
  chats: T[],
  activeConversationId?: string,
): { normal: T[]; automated: T[] } {
  const normal: T[] = [];
  const automated: T[] = [];
  for (const c of chats) {
    const inUse = c.running || Boolean(c.runningSubagents) || Boolean(c.backgroundTasks) || c.id === activeConversationId;
    (c.automated && !inUse ? automated : normal).push(c);
  }
  return { normal, automated };
}
