import { useEffect, useRef, useState } from 'react';
import type { AgentQuota, AgentType, ChatMessage, ImageAttachment, SequencedEvent } from '@shellgui/shared';
import { ArrowLeft, Terminal, WifiOff } from 'lucide-react';
import type { ShellGuiClient, StreamConnectionStatus } from '../api/client';
import { MessageBubble } from '../components/MessageBubble';
import { Composer } from '../components/Composer';
import { ChatSettingsBar } from '../components/ChatSettingsBar';
import { ChatQuotaPill } from '../components/QuotaStrip';
import { QuickTerminalSheet } from '../components/QuickTerminalSheet';
import { notifyTurnFinished } from '../notifications';

interface ChatScreenProps {
  client: ShellGuiClient;
  sessionId: string;
  agent: AgentType;
  cwd?: string;
  projectName: string;
  title: string;
  initialMessages: ChatMessage[];
  initialSinceSeq?: number;
  initialModel?: string;
  initialChrome?: boolean;
  quota?: AgentQuota | null;
  onTurnComplete?: () => void;
  onBack: () => void;
}

function normalizeUserTextForDedup(text: string): string {
  return text.replace(/\n*\[Attached image:[^\]]*\]/g, '').trim();
}

export function ChatScreen({
  client,
  sessionId,
  agent,
  cwd = '/home/francesco/Progetti',
  projectName,
  title,
  initialMessages,
  initialSinceSeq = 0,
  initialModel,
  initialChrome = false,
  quota = null,
  onTurnComplete,
  onBack,
}: ChatScreenProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [running, setRunning] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);
  const [streamStatus, setStreamStatus] = useState<StreamConnectionStatus>('connecting');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const lastSeqRef = useRef(initialSinceSeq);
  const latestAssistantTextRef = useRef('');
  const startNewAssistantRef = useRef(true);

  useEffect(() => {
    const conn = client.connectStream(sessionId, lastSeqRef.current, {
      onStatus: setStreamStatus,
      onSessionLost: () => {
        setRunning(false);
        setErrorBanner('Daemon restarted — go back and reopen the chat to resume.');
      },
      onEvent: (seqEv: SequencedEvent) => {
        if (seqEv.seq <= lastSeqRef.current) return;
        lastSeqRef.current = seqEv.seq;
        const ev = seqEv.event;
        if (ev.type === 'user_message') {
          startNewAssistantRef.current = true;
          const evNorm = normalizeUserTextForDedup(ev.text);
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === 'user' && normalizeUserTextForDedup(last.text) === evNorm) {
              return prev;
            }
            // Mid-turn reopen: history already contains [User(ev.text), Assistant(partial)].
            // Drop the partial assistant tail so the live WebSocket replay replaces it cleanly.
            const prevUser = prev[prev.length - 2];
            if (
              last &&
              last.role === 'assistant' &&
              prevUser &&
              prevUser.role === 'user' &&
              normalizeUserTextForDedup(prevUser.text) === evNorm
            ) {
              return prev.slice(0, -1);
            }
            return [
              ...prev,
              {
                id: `user-ev-${seqEv.seq}`,
                role: 'user',
                text: ev.text,
                images: ev.images,
                createdAt: seqEv.timestamp,
              },
            ];
          });
          return;
        }
        if (ev.type === 'status_change') {
          setRunning(ev.status === 'running');
          if (ev.status === 'running') {
            setErrorBanner(null);
            latestAssistantTextRef.current = '';
          }
          return;
        }
        if (ev.type === 'error') {
          setRunning(false);
          setErrorBanner(ev.message);
          notifyTurnFinished({ agent, projectName, preview: ev.message, isError: true });
          return;
        }
        if (ev.type === 'turn_complete') {
          setRunning(false);
          startNewAssistantRef.current = true;
          onTurnComplete?.();
          notifyTurnFinished({
            agent,
            projectName,
            preview: latestAssistantTextRef.current,
          });
          // Safety net: mark any still-running tool cards on the last assistant message as done
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (!last || last.role !== 'assistant' || !last.toolCalls?.some((t) => t.status === 'running')) {
              return prev;
            }
            const next = [...prev];
            next[next.length - 1] = {
              ...last,
              toolCalls: last.toolCalls.map((t) =>
                t.status === 'running' ? { ...t, status: 'done' as const } : t,
              ),
            };
            return next;
          });
          return;
        }

        setMessages((prev) => {
          const next = [...prev];
          let last = next[next.length - 1];
          if (startNewAssistantRef.current || !last || last.role !== 'assistant') {
            startNewAssistantRef.current = false;
            last = {
              id: `asst-${seqEv.seq}`,
              role: 'assistant',
              text: '',
              createdAt: seqEv.timestamp,
            };
            next.push(last);
          } else {
            last = { ...last, toolCalls: last.toolCalls ? [...last.toolCalls] : undefined };
            next[next.length - 1] = last;
          }

          if (ev.type === 'text_delta') {
            last.text += ev.text;
            latestAssistantTextRef.current = last.text;
          } else if (ev.type === 'thinking_delta') {
            last.thinking = (last.thinking ?? '') + ev.text;
          } else if (ev.type === 'tool_use') {
            last.toolCalls ??= [];
            last.toolCalls.push({
              id: ev.id,
              name: ev.name,
              input: ev.input,
              status: 'running',
            });
          } else if (ev.type === 'tool_result') {
            last.toolCalls ??= [];
            const idx = last.toolCalls.findIndex((t) => t.id === ev.id);
            if (idx !== -1) {
              last.toolCalls[idx] = {
                ...last.toolCalls[idx],
                output: ev.output,
                status: ev.isError ? 'error' : 'done',
              };
            }
          } else if (ev.type === 'question_options') {
            last.questionOptions = ev.options;
          }

          return next;
        });
      },
    });

    return () => conn.close();
  }, [client, sessionId]);

  useEffect(() => {
    if (autoScrollRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, running]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distanceFromBottom < 80;
  };

  const handleSend = async (text: string, images?: ImageAttachment[]) => {
    setErrorBanner(null);
    autoScrollRef.current = true;
    const optimisticId = `user-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      {
        id: optimisticId,
        role: 'user',
        text,
        images,
        createdAt: new Date().toISOString(),
      },
    ]);
    try {
      if (images && images.length > 0) {
        await client.sendMessage(sessionId, text, images);
      } else {
        await client.sendMessage(sessionId, text);
      }
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      setErrorBanner((err as Error).message || 'Failed to send message');
    }
  };

  const handleStop = async () => {
    try {
      await client.cancelTurn(sessionId);
    } catch (err) {
      setErrorBanner((err as Error).message || 'Failed to cancel turn');
    }
  };

  return (
    <div className="h-full flex flex-col bg-[#171715] safe-top">
      <header className="flex items-center gap-2.5 px-3 py-3 border-b border-white/[0.06] bg-[#171715]/90 backdrop-blur-md">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="w-10 h-10 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                agent === 'agy'
                  ? 'bg-sky-500/15 text-sky-300 ring-1 ring-inset ring-sky-400/20'
                  : 'bg-[#d97757]/15 text-[#e8967a] ring-1 ring-inset ring-[#d97757]/25'
              }`}
            >
              {agent}
            </span>
            <span className="text-xs text-zinc-400 truncate">{projectName}</span>
          </div>
          <h2 className="text-sm font-medium text-[#f4f3ee] truncate mt-0.5">{title}</h2>
        </div>
        <ChatQuotaPill quota={quota} />
        <button
          type="button"
          onClick={() => setShowTerminal(true)}
          aria-label="Open terminal"
          className="w-9 h-9 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all shrink-0"
        >
          <Terminal className="w-4 h-4" />
        </button>
        <span
          title={streamStatus}
          className={`w-2.5 h-2.5 rounded-full shrink-0 mr-1 ${
            streamStatus === 'connected'
              ? 'bg-emerald-400 shadow-sm shadow-emerald-400/40'
              : streamStatus === 'reconnecting'
                ? 'bg-amber-400 animate-pulse'
                : 'bg-zinc-600'
          }`}
        />
      </header>

      {streamStatus === 'reconnecting' && (
        <div className="flex items-center justify-center gap-2 bg-amber-500/15 text-amber-300 text-xs py-1.5 px-3 border-b border-amber-500/20">
          <WifiOff className="w-3.5 h-3.5" />
          Reconnecting to PC over Tailscale...
        </div>
      )}

      {errorBanner && (
        <div className="bg-red-500/15 text-red-300 text-xs py-2 px-4 border-b border-red-500/20">
          {errorBanner}
        </div>
      )}

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 py-4 space-y-5"
      >
        {messages.length === 0 && !running ? (
          <div className="text-center py-16 text-zinc-500 text-sm">
            Send a prompt to start working with <span className="text-zinc-300">{agent}</span> in{' '}
            <span className="text-zinc-300">{projectName}</span>.
          </div>
        ) : (
          <>
            {messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} onSelectOption={handleSend} />
            ))}
            {running && (
              <div className="inline-flex items-center gap-2.5 px-3.5 py-2 rounded-full bg-[#21201e] border border-white/[0.06] text-xs text-zinc-300">
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#d97757] animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[#d97757] animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[#d97757] animate-bounce" />
                </span>
                <span>Thinking...</span>
              </div>
            )}
          </>
        )}
      </div>

      <ChatSettingsBar
        client={client}
        sessionId={sessionId}
        agent={agent}
        initialModel={initialModel}
        initialChrome={initialChrome}
        disabled={running}
        onError={setErrorBanner}
      />

      <Composer running={running} onSend={handleSend} onStop={handleStop} />

      {showTerminal && (
        <QuickTerminalSheet
          client={client}
          cwd={cwd}
          projectName={projectName}
          onClose={() => setShowTerminal(false)}
        />
      )}
    </div>
  );
}
