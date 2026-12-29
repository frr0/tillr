import type { AgentType, NativeBillingMode } from '@tillr/shared';
import type { ConnectionConfig } from '@tillr/shared/client';

export interface NewChatChoice {
  agent: AgentType;
  cwd: string;
  model?: string;
  billingMode?: NativeBillingMode;
}

/** The chat shown in the panel, restored when the panel is opened again. */
export interface OpenChat {
  agent: AgentType;
  cwd: string;
  sessionId: string;
  conversationId?: string;
  title: string;
}

const CONNECTION = 'tillr.connection';
const CHOICE = 'tillr.newChat';
const OPEN_CHAT = 'tillr.openChat';
const LOCAL_CHATS = 'tillr.localChats';

/** `GET /api/conversations` does not cover these agents, so the extension remembers their chats. */
const UNLISTED_AGENTS: readonly AgentType[] = ['native', 'copilot', 'kimi', 'grok', 'mistral'];
const MAX_LOCAL_CHATS = 50;

export interface LocalChat {
  agent: AgentType;
  conversationId: string;
  cwd: string;
  title: string;
  updatedAt: string;
}

// Only `storage.local`: the token must never be synced to the browser account.
async function load<T>(key: string): Promise<T | null> {
  return ((await chrome.storage.local.get(key))[key] as T | undefined) ?? null;
}

export const loadConnection = () => load<ConnectionConfig>(CONNECTION);
export const saveConnection = (config: ConnectionConfig) => chrome.storage.local.set({ [CONNECTION]: config });
export const loadChoice = () => load<NewChatChoice>(CHOICE);
export const saveChoice = (choice: NewChatChoice) => chrome.storage.local.set({ [CHOICE]: choice });
export const loadOpenChat = () => load<OpenChat>(OPEN_CHAT);
export const saveOpenChat = (chat: OpenChat | null) =>
  chat ? chrome.storage.local.set({ [OPEN_CHAT]: chat }) : chrome.storage.local.remove(OPEN_CHAT);

// The list is read, changed and written back, so these operations run one at a time.
let queue: Promise<unknown> = Promise.resolve();
function inOrder<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

export const loadLocalChats = () => inOrder(async () => (await load<LocalChat[]>(LOCAL_CHATS)) ?? []);

/** Puts a chat opened or used here at the top of the list; agents the daemon lists are ignored. */
export function rememberChat(chat: Omit<LocalChat, 'updatedAt'>): Promise<void> {
  if (!UNLISTED_AGENTS.includes(chat.agent)) return Promise.resolve();
  const { agent, conversationId, cwd, title } = chat;
  return inOrder(async () => {
    const others = ((await load<LocalChat[]>(LOCAL_CHATS)) ?? []).filter(
      (c) => c.agent !== agent || c.conversationId !== conversationId,
    );
    const entry = { agent, conversationId, cwd, title, updatedAt: new Date().toISOString() };
    await chrome.storage.local.set({ [LOCAL_CHATS]: [entry, ...others].slice(0, MAX_LOCAL_CHATS) });
  });
}

export const clearAll = () =>
  inOrder(() => chrome.storage.local.remove([CONNECTION, CHOICE, OPEN_CHAT, LOCAL_CHATS]));
