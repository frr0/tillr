import { useEffect, useRef, useState } from 'react';
import type { AgentType, ChatMessage, SequencedEvent } from '@shellgui/shared';
import { ArrowLeft, WifiOff } from 'lucide-react';
import type { ShellGuiClient, StreamConnectionStatus } from '../api/client';
import { MessageBubble } from '../components/MessageBubble';
import { Composer } from '../components/Composer';

interface ChatScreenProps {
  client: ShellGuiClient;
  sessionId: string;
  agent: AgentType;
  projectName: string;
  title: string;
  initialMessages: ChatMessage[];
  onBack: () => void;
}

export function ChatScreen({
  client,
  sessionId,
  agent,
  projectName,
  title,
  initialMessages,
  onBack,
}: ChatScreenProps) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [running, setRunning] = useState(false);
  const [streamStatus, setStreamStatus] = useState<StreamConnectionStatus>('connecting');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    const conn = client.connectStream(sessionId, lastSeqRef.current, {
      onStatus: setStreamStatus,
      onEvent: (seqEv: SequencedEvent) => {
        if (seqEv.seq <= lastSeqRef.current) return;
        lastSeqRef.current = seqEv.seq;
        const ev = seqEv.event;
        if (ev.type === 'status_change') {
          setRunning(ev.status === 'running');
          if (ev.status === 'running') setErrorBanner(null);
          return;
        }
        if (ev.type === 'error') {
          setRunning(false);
          setErrorBanner(ev.message);
          return;
        }
        if (ev.type === 'turn_complete') {
          setRunning(false);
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
          if (!last || last.role !== 'assistant') {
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

  const handleSend = async (text: string) => {
    setErrorBanner(null);
    autoScrollRef.current = true;
    const optimisticId = `user-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      {
        id: optimisticId,
        role: 'user',
        text,
        createdAt: new Date().toISOString(),
      },
    ]);
    try {
      await client.sendMessage(sessionId, text);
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
    <div className="h-full flex flex-col bg-[#141413] safe-top">
      <header className="flex items-center gap-3 px-3 py-3 border-b border-zinc-800/80">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="p-2 rounded-xl text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase ${
                agent === 'agy' ? 'bg-sky-500/15 text-sky-300' : 'bg-amber-500/15 text-amber-300'
              }`}
            >
              {agent}
            </span>
            <span className="text-xs text-zinc-400 truncate">{projectName}</span>
          </div>
          <h2 className="text-sm font-medium text-[#f5f4ef] truncate">{title}</h2>
        </div>
        <span
          title={streamStatus}
          className={`w-2.5 h-2.5 rounded-full shrink-0 ${
            streamStatus === 'connected'
              ? 'bg-emerald-400'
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
              <div className="flex items-center gap-2.5 py-1 text-xs text-zinc-400">
                <span className="inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-bounce" />
                </span>
                <span>Sta rispondendo...</span>
              </div>
            )}
          </>
        )}
      </div>

      <Composer running={running} onSend={handleSend} onStop={handleStop} />
    </div>
  );
}
