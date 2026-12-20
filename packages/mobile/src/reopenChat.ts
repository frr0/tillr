import type { ChatMessage, CreateSessionResponse, AgentType } from '@shellgui/shared';
import type { ShellGuiClient } from './api/client';

export interface ReopenedChat {
  history: ChatMessage[];
  session: CreateSessionResponse;
}

export interface ReopenOptions {
  attempts?: number;
  delayMs?: number;
  /** Checked before every attempt so retries stop when the user left the chat. */
  isCancelled?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Opens a session for an existing conversation again after the daemon forgot the old one,
 * retrying while the daemon comes back. Returns null when it gave up or was cancelled.
 */
export async function reopenConversation(
  client: ShellGuiClient,
  chat: { agent: AgentType; cwd: string; conversationId: string },
  options: ReopenOptions = {},
): Promise<ReopenedChat | null> {
  const attempts = options.attempts ?? 6;
  const delayMs = options.delayMs ?? 1500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < attempts; i++) {
    if (options.isCancelled?.()) return null;
    try {
      const [history, session] = await Promise.all([
        client.getConversation(chat.agent, chat.conversationId),
        client.createSession({
          agent: chat.agent,
          cwd: chat.cwd,
          conversationId: chat.conversationId,
        }),
      ]);
      return { history, session };
    } catch {
      if (i < attempts - 1) await sleep(delayMs * (i + 1));
    }
  }
  return null;
}
