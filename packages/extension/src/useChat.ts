import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { AgentType, ChatMessage, ImageAttachment, ResolveMcpRequestBody, StreamEventPayload } from '@tillr/shared';
import type { TillrClient } from '@tillr/shared/client';
import { chatReducer, initialChatState } from './chatState';
import { buildSessionRequest, type SessionChoice } from './session';
import { loadOpenChat, rememberChat, saveOpenChat, type OpenChat } from './storage';

export type Connection = 'online' | 'offline' | 'unauthorized';
export type ChatPhase = 'new' | 'loading' | 'ready' | 'gone';

const TRANSCRIPT_AGENTS: readonly AgentType[] = ['claude', 'agy', 'codex', 'opencode'];
const HEALTH_INTERVAL_MS = 10_000;

const statusOf = (err: unknown) => (err as { status?: number } | null)?.status;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function loadHistory(
  client: TillrClient,
  agent: AgentType,
  conversationId: string,
): Promise<{ history?: ChatMessage[]; log?: StreamEventPayload[] }> {
  if (TRANSCRIPT_AGENTS.includes(agent)) return { history: await client.getConversation(agent, conversationId) };
  const { events } = await client.getConversationEvents(agent, conversationId);
  return { log: events.map((e) => e.event) };
}

export interface UseChatOptions {
  retryDelayMs?: number;
  /** The key of the shown chat changed but it is the same chat. */
  onRename?: (from: string, to: string) => void;
}

/** Identifies a chat in the panel, for what is kept per chat. */
export const chatDraftKey = (chat: OpenChat | null) =>
  !chat ? 'new' : chat.conversationId ? `${chat.agent}:${chat.conversationId}` : `session:${chat.sessionId}`;

export function useChat(client: TillrClient, options: UseChatOptions = {}) {
  const retryDelayMs = options.retryDelayMs ?? 1500;
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [chat, setChat] = useState<OpenChat | null>(null);
  const [phase, setPhase] = useState<ChatPhase>('new');
  const [connection, setConnection] = useState<Connection>('online');
  const [sending, setSending] = useState(false);
  // True once the saved chat, if any, has taken the panel.
  const [restored, setRestored] = useState(false);
  const onRename = useRef(options.onRename);
  onRename.current = options.onRename;
  // Bumped whenever another chat takes over, so late results of the previous one are dropped.
  const generation = useRef(0);
  const stream = useRef<{ close: () => void } | null>(null);
  const chatRef = useRef<OpenChat | null>(null);
  // Set below, once `open` exists. It reads the chat as it is when the session is lost.
  const onLost = useRef(() => {});

  const remember = useCallback((target: OpenChat) => {
    if (target.conversationId) void rememberChat({ ...target, conversationId: target.conversationId });
  }, []);

  const show = useCallback((next: OpenChat | null) => {
    if (next) remember(next);
    const previous = chatRef.current;
    if (next && previous?.sessionId && previous.sessionId === next.sessionId) {
      onRename.current?.(chatDraftKey(previous), chatDraftKey(next));
    }
    chatRef.current = next;
    setChat(next);
    void saveOpenChat(next);
  }, [remember]);

  const probe = useCallback(async () => {
    try {
      await client.health();
      setConnection('online');
    } catch (err) {
      setConnection(statusOf(err) === 401 ? 'unauthorized' : 'offline');
    }
  }, [client]);

  const takeOver = useCallback(() => {
    stream.current?.close();
    stream.current = null;
    return ++generation.current;
  }, []);

  const connect = useCallback(
    (sessionId: string, sinceSeq: number) => {
      const mine = generation.current;
      stream.current = client.connectStream(sessionId, sinceSeq, {
        onEvent: (event) => {
          if (generation.current === mine) dispatch({ type: 'event', event });
        },
        onStatus: (status) => {
          if (generation.current !== mine) return;
          if (status === 'connected') setConnection('online');
          if (status === 'reconnecting') void probe();
        },
        onSessionLost: () => {
          if (generation.current === mine) onLost.current();
        },
      });
    },
    [client, probe],
  );

  /** Creates or re-attaches the session of an existing conversation, retrying while the daemon is away. */
  const open = useCallback(
    async (target: SessionChoice & { conversationId: string; title: string }): Promise<void> => {
      const mine = takeOver();
      const { title, ...choice } = target;
      setPhase('loading');
      if (chatRef.current?.agent !== choice.agent || chatRef.current.conversationId !== choice.conversationId) {
        // Switching chats: drop the previous one at once, without persisting until this one loads.
        const pending = { agent: choice.agent, cwd: choice.cwd, sessionId: '', conversationId: choice.conversationId, title };
        chatRef.current = pending;
        setChat(pending);
        dispatch({ type: 'reset' });
      }
      for (let attempt = 1; ; attempt++) {
        try {
          // In this order: the session fixes the replay point first, so a turn that ends in between
          // is covered by the history or the replay. The reverse order could lose its last part.
          const session = await client.createSession(buildSessionRequest(choice));
          if (generation.current !== mine) return;
          const history = await loadHistory(client, choice.agent, choice.conversationId);
          if (generation.current !== mine) return;
          dispatch({
            type: 'reset',
            ...history,
            resumeFromSeq: session.resumeFromSeq ?? 0,
            conversationId: choice.conversationId,
            running: session.status === 'running',
          });
          show({ agent: choice.agent, cwd: session.cwd, sessionId: session.sessionId, conversationId: choice.conversationId, title });
          setConnection('online');
          setPhase('ready');
          connect(session.sessionId, session.resumeFromSeq ?? 0);
          return;
        } catch (err) {
          if (generation.current !== mine) return;
          const status = statusOf(err);
          if (status === 401) {
            setConnection('unauthorized');
            return;
          }
          // Client errors will not fix themselves; network and server errors may.
          if (status && status < 500 && status !== 429) {
            dispatch({ type: 'failed', message: messageOf(err) });
            setPhase('gone');
            return;
          }
          setConnection('offline');
          await new Promise((r) => setTimeout(r, Math.min(retryDelayMs * attempt, 10_000)));
          if (generation.current !== mine) return;
        }
      }
    },
    [client, connect, retryDelayMs, show, takeOver],
  );

  onLost.current = () => {
    const current = chatRef.current;
    if (current?.conversationId) void open({ ...current, conversationId: current.conversationId });
    else setPhase('gone');
  };

  /** Follows a session known only by id: one without a conversation yet, or a handoff target. */
  const follow = useCallback(
    (target: OpenChat) => {
      takeOver();
      dispatch({ type: 'reset' });
      show(target);
      setPhase('ready');
      connect(target.sessionId, 0);
    },
    [connect, show, takeOver],
  );

  const newChat = useCallback(() => {
    takeOver();
    dispatch({ type: 'reset' });
    show(null);
    setPhase('new');
  }, [show, takeOver]);

  // The conversation id shows up on the stream; keep it so the chat can be reopened.
  useEffect(() => {
    const current = chatRef.current;
    if (!current || !state.conversationId || current.conversationId === state.conversationId) return;
    show({ ...current, conversationId: state.conversationId });
  }, [state.conversationId, show]);

  useEffect(() => {
    let cancelled = false;
    void loadOpenChat().then((saved) => {
      if (cancelled) return;
      if (saved && generation.current === 0) {
        if (saved.conversationId) void open({ ...saved, conversationId: saved.conversationId });
        else follow(saved);
      }
      setRestored(true);
    });
    void probe();
    const timer = setInterval(() => void probe(), HEALTH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      takeOver();
      generation.current = 0;
    };
  }, [follow, open, probe, takeOver]);

  /** Sends a message, creating the session first for a new chat. Resolves false when it failed. */
  const send = useCallback(
    async (text: string, choice: SessionChoice, images?: ImageAttachment[], title = text.slice(0, 60)): Promise<boolean> => {
      setSending(true);
      try {
        let current = chatRef.current;
        if (!current) {
          const mine = takeOver();
          const session = await client.createSession(buildSessionRequest(choice));
          if (generation.current !== mine) return false;
          current = { agent: choice.agent, cwd: session.cwd, sessionId: session.sessionId, title };
          onRename.current?.(chatDraftKey(null), chatDraftKey(current));
          dispatch({ type: 'reset', resumeFromSeq: session.resumeFromSeq ?? 0 });
          show(current);
          setPhase('ready');
          connect(session.sessionId, session.resumeFromSeq ?? 0);
        }
        await client.sendMessage(current.sessionId, text, images);
        remember(chatRef.current ?? current);
        return true;
      } catch (err) {
        if (statusOf(err) === 401) setConnection('unauthorized');
        else if (statusOf(err) === 404 && chatRef.current) setPhase('gone');
        dispatch({ type: 'failed', message: messageOf(err) });
        return false;
      } finally {
        setSending(false);
      }
    },
    [client, connect, remember, show, takeOver],
  );

  const stop = useCallback(async () => {
    const current = chatRef.current;
    if (!current) return;
    try {
      await client.cancelTurn(current.sessionId);
    } catch (err) {
      dispatch({ type: 'failed', message: messageOf(err) });
    }
  }, [client]);

  /** Answers an approval or a question. A request the daemon no longer knows is just closed. */
  const resolve = useCallback(
    async (requestId: string, body: ResolveMcpRequestBody) => {
      const current = chatRef.current;
      if (!current) return;
      try {
        await client.resolveMcpRequest(current.sessionId, requestId, body);
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
        dispatch({ type: 'request_closed', requestId });
      }
    },
    [client],
  );

  return { state, chat, phase, restored, connection, sending, open, follow, newChat, send, stop, resolve };
}
