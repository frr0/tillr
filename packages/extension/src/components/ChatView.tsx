import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ConversationSummary } from '@tillr/shared';
import type { TillrClient } from '@tillr/shared/client';
import { captureScreenshot, captureSelection } from '../attachments/capture';
import { composeMessage } from '../attachments/message';
import { useAttachments, useInbox } from '../attachments/useAttachments';
import { useBrowser, useBrowserGrant } from '../browser/useBrowser';
import { isReadOnlyAgent } from '../session';
import { loadChoice, loadLocalChats, saveChoice, type LocalChat, type NewChatChoice } from '../storage';
import { chatDraftKey, useChat } from '../useChat';
import { AttachmentChips } from './Attachments';
import { AlwaysSites, BrowserBar, BrowserCard } from './BrowserCards';
import { MessageView } from './MessageView';
import { Pickers } from './Pickers';
import { ApprovalCard, QuestionCard } from './RequestCards';

const DEFAULT_CHOICE: NewChatChoice = { agent: 'claude', cwd: '' };

/** The daemon's chats plus the locally remembered ones it does not list, latest first. */
function mergeChats(listed: ConversationSummary[], local: LocalChat[]): ConversationSummary[] {
  const known = new Set(listed.map((c) => chatKey(c.agent, c.id)));
  const extra = local
    .filter((c) => !known.has(chatKey(c.agent, c.conversationId)))
    .map(({ conversationId, ...c }) => ({ ...c, id: conversationId, running: false }));
  return [...listed.filter((c) => !c.automated), ...extra].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Conversation ids are only unique per agent. */
const chatKey = (agent: string, id: string) => `${agent}:${id}`;

const DOT = { online: 'bg-green-500', offline: 'bg-zinc-400', unauthorized: 'bg-red-500' } as const;

export function ChatView({ client, onDisconnect }: { client: TillrClient; onDisconnect: () => void }) {
  const attachments = useAttachments();
  const { state, chat, phase, restored, connection, sending, open, follow, newChat, send, stop, resolve } = useChat(client, {
    onRename: attachments.rename,
  });
  const draftKey = chatDraftKey(chat);
  const pending = attachments.drafts[draftKey] ?? [];
  useInbox(draftKey, restored && (phase === 'new' || phase === 'ready'), attachments.add);
  // null until the saved choice is read, so that nothing overwrites it before.
  const [choice, setChoice] = useState<NewChatChoice | null>(null);
  const [chats, setChats] = useState<ConversationSummary[]>([]);
  const [settings, setSettings] = useState(false);
  const [draft, setDraft] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const sessionId = phase === 'ready' && chat?.sessionId ? chat.sessionId : null;
  const browser = useBrowser(client);
  const grant = useBrowserGrant(client, sessionId, state.browser);
  const pendingCard = browser.state.card;
  // Never carried over to the next new chat.
  const [newChatBrowser, setNewChatBrowser] = useState(false);
  useEffect(() => {
    if (phase !== 'new') setNewChatBrowser(false);
  }, [phase]);

  const refreshChats = useCallback(() => {
    void Promise.all([client.listConversations().catch(() => null), loadLocalChats()]).then(([listed, local]) => {
      // Keep the previous list when the daemon cannot be asked.
      if (listed) setChats(mergeChats(listed, local));
    });
  }, [client]);

  useEffect(() => {
    void loadChoice()
      .catch(() => null)
      .then((saved) => setChoice(saved ?? DEFAULT_CHOICE));
  }, []);

  useEffect(() => {
    if (choice) void saveChoice(choice);
  }, [choice]);

  useEffect(() => {
    if (connection === 'online' && !state.running) refreshChats();
  }, [connection, state.running, chat?.conversationId, refreshChats]);

  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: 'end' });
  }, [state.messages, state.approvals, state.questions, pendingCard?.card.id]);

  const changeChoice = useCallback((update: (current: NewChatChoice) => NewChatChoice) => {
    setChoice((current) => (current ? update(current) : current));
  }, []);

  const current = choice ?? DEFAULT_CHOICE;
  const selected = chat?.conversationId ? chatKey(chat.agent, chat.conversationId) : '';
  const agent = chat?.agent ?? current.agent;
  const canSend =
    !sending && !state.running && connection === 'online' && (phase === 'ready' || (phase === 'new' && !!choice?.cwd));

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    const sent = pending;
    if ((!text && !sent.length) || !canSend) return;
    const message = composeMessage(text, sent);
    setDraft('');
    const request = { ...current, browser: newChatBrowser };
    if (await send(message.text, request, message.images, message.title)) attachments.remove(sent.map((a) => a.id));
    else setDraft(text);
  };

  const attach = async (capture: typeof captureScreenshot) => {
    const target = draftKey;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    attachments.add(target, [await capture(tab)]);
  };

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center gap-2 border-b border-zinc-200 p-2 dark:border-zinc-800">
        <span className="font-semibold">tillr</span>
        <span role="status" aria-label={connection} title={connection} className={`size-2 rounded-full ${DOT[connection]}`} />
        <select
          className="field min-w-0 flex-1"
          aria-label="Chat"
          value={selected}
          onFocus={refreshChats}
          onChange={(e) => {
            const picked = chats.find((c) => chatKey(c.agent, c.id) === e.target.value);
            if (!picked) return newChat();
            void open({ agent: picked.agent, cwd: picked.cwd || current.cwd, conversationId: picked.id, title: picked.title });
          }}
        >
          <option value="">{chat ? chat.title : 'New chat'}</option>
          {selected && !chats.some((c) => chatKey(c.agent, c.id) === selected) && (
            <option value={selected}>{chat?.title}</option>
          )}
          {chats.map((c) => (
            <option key={chatKey(c.agent, c.id)} value={chatKey(c.agent, c.id)}>
              {c.title} · {c.agent}
            </option>
          ))}
        </select>
        <button type="button" className="btn" aria-label="New chat" onClick={newChat}>+</button>
        <button type="button" className="btn" aria-label="Settings" aria-expanded={settings} onClick={() => setSettings(!settings)}>
          ⚙
        </button>
      </header>

      {settings && (
        <div className="flex items-center justify-between gap-2 border-b border-zinc-200 p-2 text-xs dark:border-zinc-800">
          <span className="truncate">{client.config.scheme === 'https'
            ? `https://${client.config.host}${client.config.port === 443 ? '' : `:${client.config.port}`}`
            : `${client.config.host}:${client.config.port}`}</span>
          <button type="button" className="btn" onClick={onDisconnect}>Disconnect</button>
        </div>
      )}
      {settings && <AlwaysSites sites={browser.state.always} onRemove={(site) => browser.post({ type: 'remove_site', site })} />}

      {phase === 'new' && choice && <Pickers client={client} online={connection === 'online'} choice={choice} onChange={changeChoice} />}
      {phase === 'new' && choice && !isReadOnlyAgent(choice.agent) && (
        <label className="flex items-center gap-1 border-b border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800">
          <input type="checkbox" checked={newChatBrowser} onChange={(e) => setNewChatBrowser(e.target.checked)} />
          Browser
        </label>
      )}

      {isReadOnlyAgent(agent) && (
        <p className="border-b border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800">
          <span className="mr-1 rounded bg-sky-600 px-1.5 py-0.5 font-medium text-white">Read-only</span>
          {agent} cannot change files or run commands, and has no browser tools.
        </p>
      )}

      {connection === 'offline' && <p role="alert" className="banner">Daemon offline. Reconnecting…</p>}
      {connection === 'unauthorized' && (
        <p role="alert" className="banner">The daemon rejected the token. Disconnect in settings and pair again.</p>
      )}

      <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {phase === 'loading' && <p className="text-xs text-zinc-500">Loading chat…</p>}
        {state.messages.map((m) => (
          <MessageView key={m.id} message={m} />
        ))}
        {state.options.map((o) => (
          <button key={o.value} type="button" className="btn text-left" disabled={!canSend} onClick={() => void send(o.value, current)}>
            {o.label}
          </button>
        ))}
        {state.running && <p className="text-xs text-zinc-500">Working…</p>}
        {state.interrupted && <p className="text-xs text-amber-600">The last turn was interrupted.</p>}
        {state.error && <p role="alert" className="text-xs text-red-500">{state.error}</p>}
        {phase === 'gone' && (
          <p role="alert" className="text-xs">This session is gone. Start a new chat or pick one from the list.</p>
        )}
        {state.handoff && chat && (
          <button
            type="button"
            className="btn"
            onClick={() =>
              follow({ agent: state.handoff!.agent, cwd: chat.cwd, sessionId: state.handoff!.sessionId, title: chat.title })
            }
          >
            Continued in a new session. Open it
          </button>
        )}
        {state.approvals.map((a) => (
          <ApprovalCard key={a.requestId} request={a} onResolve={resolve} />
        ))}
        {state.questions.map((q) => (
          <QuestionCard key={q.requestId} request={q} onResolve={resolve} />
        ))}
        {pendingCard && (
          <BrowserCard
            key={pendingCard.card.id}
            card={pendingCard.card}
            otherChat={pendingCard.sessionId !== chat?.sessionId}
            asking={browser.asking === pendingCard.card.id}
            onRespond={(choice) => browser.respond(pendingCard.sessionId, pendingCard.card, choice)}
          />
        )}
        <div ref={bottom} />
      </main>

      <div className="flex flex-wrap items-center gap-2 border-t border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800">
        <button type="button" className="btn" aria-label="Attach selection" title="Attach selection" onClick={() => void attach(captureSelection)}>
          ❝
        </button>
        <button type="button" className="btn" aria-label="Attach screenshot" title="Attach screenshot" onClick={() => void attach(captureScreenshot)}>
          🖼
        </button>
        <BrowserBar
          state={browser.state}
          sessionId={sessionId}
          grant={grant}
          error={browser.error}
          onToggle={(enabled) => {
            // Off applies here at once, whatever the daemon answers.
            if (!enabled) browser.post({ type: 'stop', sessionId: sessionId! });
            void grant.set(enabled);
          }}
          onShare={() => void browser.share(sessionId!)}
          onStop={browser.stop}
          onPost={browser.post}
        />
        {attachments.notice?.chat === draftKey && (
          <p role="alert" className="w-full text-red-500">{attachments.notice.message}</p>
        )}
      </div>

      {pending.length > 0 && (
        <AttachmentChips attachments={pending} disabled={sending} onRemove={(id) => attachments.remove([id])} />
      )}

      <form className="flex items-end gap-2 border-t border-zinc-200 p-2 dark:border-zinc-800" onSubmit={(e) => void submit(e)}>
        <textarea
          className="field min-w-0 flex-1 resize-none"
          rows={2}
          aria-label="Message"
          placeholder="Message"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        {state.running ? (
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              if (chat?.sessionId) browser.post({ type: 'abort', sessionId: chat.sessionId });
              void stop();
            }}
          >
            Stop
          </button>
        ) : (
          <button type="submit" className="btn-primary" disabled={!canSend || (!draft.trim() && !pending.length)}>Send</button>
        )}
      </form>
    </div>
  );
}
