import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js';
import { Clipboard } from '@capacitor/clipboard';
import type { ChatMessage, CheckpointListItem, SubagentInfo, ToolCallBlock } from '@tillr/shared';
import { Check, Copy, ChevronDown, ChevronRight, Brain, MoreHorizontal, RotateCcw } from 'lucide-react';
import { ToolCallCard, isSubagentToolName } from './ToolCallCard';
import { isDelegateToolCovered, type DelegationEntry } from './DelegationCard';
import { Linkify } from './Linkify';

/** Groups child tool calls (those with `parentToolUseId`) under their parent tool call id. */
export function collectChildTools(messages: ChatMessage[]): Map<string, ToolCallBlock[]> {
  const byParent = new Map<string, ToolCallBlock[]>();
  for (const message of messages) {
    for (const tool of message.toolCalls ?? []) {
      if (!tool.parentToolUseId) continue;
      const list = byParent.get(tool.parentToolUseId);
      if (list) list.push(tool);
      else byParent.set(tool.parentToolUseId, [tool]);
    }
  }
  return byParent;
}

/** True when a running Activity panel entry covers this tool call (suppresses duplicate spinner). */
export function isToolTrackedInPanel(tool: ToolCallBlock, subagents: SubagentInfo[]): boolean {
  if (tool.status !== 'running') return false;
  const runningSubs = subagents.filter((s) => s.status === 'running');
  if (runningSubs.length === 0) return false;
  if (runningSubs.some((s) => s.toolUseId && s.toolUseId === tool.id)) return true;
  if (
    isSubagentToolName(tool.name) &&
    runningSubs.some((s) => (s.kind ?? 'subagent') === 'subagent' && !s.toolUseId)
  ) {
    return true;
  }
  return false;
}

const SUPERVISOR_PREFIX = 'Verification failed (attempt ';

/** Automatic verification follow-up (marked by the daemon, or detected by prefix in older history). */
export function isSupervisorMessage(message: ChatMessage): boolean {
  return message.role === 'user' && (message.source === 'supervisor' || message.source === 'handoff' || message.source === 'side_report' || (message.source === undefined && message.text.startsWith(SUPERVISOR_PREFIX)));
}

function SupervisorMessage({ message }: { message: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  const [firstLine, ...rest] = message.text.split('\n');
  const hasMore = rest.some((line) => line.trim());
  const label = message.source === 'handoff' ? '📝 Handoff' : message.source === 'side_report' ? '⚡ Parallel results' : '🛡 Supervisor';
  return (
    <div className="flex justify-start" data-testid="supervisor-message">
      <div className="max-w-[92%] w-full rounded-2xl border border-white/[0.06] bg-[#111113] px-3.5 py-2.5 text-xs text-zinc-400">
        <div className="flex items-start gap-2">
          <span className="shrink-0 font-medium text-zinc-300">{label}</span>
          <span className={`min-w-0 flex-1 ${expanded ? 'whitespace-pre-wrap break-words' : 'truncate'}`}>
            <Linkify text={expanded ? message.text : firstLine} />
          </span>
          {hasMore && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse supervisor message' : 'Expand supervisor message'}
              onClick={() => setExpanded((open) => !open)}
              className="shrink-0 text-zinc-500 hover:text-zinc-200"
            >
              {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

interface MessageBubbleProps {
  message: ChatMessage;
  onSelectOption?: (value: string) => void;
  onOpenLink?: (href: string) => void;
  checkpoint?: CheckpointListItem;
  rewindDisabled?: boolean;
  onRewind?: (checkpoint: CheckpointListItem) => void;
  /** Delegations on this session; their `delegate` tool calls render as a DelegationCard instead. */
  delegations?: DelegationEntry[];
  /** Child tool calls grouped by parent tool call id across the conversation. */
  childToolsByParent?: Map<string, ToolCallBlock[]>;
  /** Active/finished items in the Activity panel, used to suppress duplicate spinners. */
  subagents?: SubagentInfo[];
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'obsidian:', 'file:']);

export function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed;
  }
  const normalized = trimmed.replace(/[\u0000-\u0020]+/g, '');
  const colon = normalized.indexOf(':');
  const question = normalized.indexOf('?');
  const hash = normalized.indexOf('#');
  const slash = normalized.indexOf('/');
  const hasProtocol =
    colon !== -1 &&
    (question === -1 || colon < question) &&
    (hash === -1 || colon < hash) &&
    (slash === -1 || colon < slash);
  if (!hasProtocol) {
    return trimmed;
  }
  const protocol = normalized.slice(0, colon + 1).toLowerCase();
  return ALLOWED_PROTOCOLS.has(protocol) ? trimmed : '';
}

export function isLocalMarkdownLink(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('obsidian:')
  ) {
    return false;
  }
  const withoutFragment = trimmed.split('#', 1)[0];
  return /\.(?:md|markdown)$/i.test(withoutFragment);
}

function isObsidianOrMarkdownHref(href: string): boolean {
  return href.trim().toLowerCase().startsWith('obsidian://') || isLocalMarkdownLink(href);
}

export async function copyText(text: string): Promise<void> {
  try {
    await Clipboard.write({ string: text });
  } catch {
    await navigator.clipboard?.writeText(text);
  }
}

function CodeBlock({ className, children }: { className?: string; children?: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const raw = String(children ?? '').replace(/\n$/, '');
  const match = /language-(\w+)/.exec(className ?? '');
  const lang = match?.[1];

  const highlighted =
    lang && hljs.getLanguage(lang)
      ? hljs.highlight(raw, { language: lang }).value
      : hljs.highlightAuto(raw).value;

  const handleCopy = async () => {
    await copyText(raw);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="my-2.5 rounded-[24px] overflow-hidden border border-zinc-800 bg-[#070708]">
      <div className="flex items-center justify-between px-4 py-1.5 bg-[#111113] border-b border-zinc-800 text-[11px] text-zinc-400">
        <span className="font-mono">{lang ?? 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          className="inline-flex items-center gap-1 text-zinc-300 hover:text-white py-0.5 px-2.5 rounded-full hover:bg-white/[0.06]"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-xs leading-relaxed font-mono">
        <code dangerouslySetInnerHTML={{ __html: highlighted }} />
      </pre>
    </div>
  );
}

export function MarkdownBlock({
  text,
  onOpenLink,
}: {
  text: string;
  onOpenLink?: (href: string) => void;
}) {
  return (
    <div className="max-w-none break-words space-y-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:my-1.5 [&_li]:my-0.5 [&_blockquote]:border-l-2 [&_blockquote]:border-zinc-700 [&_blockquote]:pl-3 [&_blockquote]:text-zinc-400 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-zinc-800 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_td]:border [&_td]:border-zinc-800 [&_td]:px-2 [&_td]:py-1 [&_a]:text-amber-400 [&_a]:underline [&_a]:cursor-pointer">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeUrlTransform}
        components={{
          a({ node: _node, href, children, ...rest }) {
            if (!href) {
              return <span {...rest}>{children}</span>;
            }
            if (isObsidianOrMarkdownHref(href)) {
              return (
                <a
                  href={href}
                  className="text-amber-400 underline cursor-pointer"
                  onClick={(e) => {
                    e.preventDefault();
                    onOpenLink?.(href);
                  }}
                  {...rest}
                >
                  {children}
                </a>
              );
            }
            if (/^https?:\/\//i.test(href)) {
              return (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-amber-400 underline cursor-pointer"
                  {...rest}
                >
                  {children}
                </a>
              );
            }
            return (
              <a
                href={href}
                className="text-amber-400 underline cursor-pointer"
                {...rest}
              >
                {children}
              </a>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className, children, ...rest }) {
            const isBlock = Boolean(className) || String(children).includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code
                className="rounded-full bg-zinc-800/90 px-2 py-0.5 text-[13px] font-mono text-amber-200"
                {...rest}
              >
                {children}
              </code>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

type RenderGroup =
  | { type: 'text'; text: string }
  | { type: 'tools'; tools: ToolCallBlock[] };

function buildRenderGroups(message: ChatMessage): RenderGroup[] | null {
  if (!message.parts || message.parts.length === 0) return null;
  const toolById = new Map((message.toolCalls ?? []).map((t) => [t.id, t]));
  const renderedToolIds = new Set<string>();
  const groups: RenderGroup[] = [];

  for (const part of message.parts) {
    if (part.type === 'text') {
      if (!part.text.trim()) continue;
      const prev = groups[groups.length - 1];
      if (prev && prev.type === 'text') {
        prev.text = `${prev.text}\n\n${part.text}`;
      } else {
        groups.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'tool') {
      const tool = toolById.get(part.toolId);
      if (!tool || renderedToolIds.has(tool.id)) continue;
      renderedToolIds.add(tool.id);
      const prev = groups[groups.length - 1];
      if (prev && prev.type === 'tools') {
        prev.tools.push(tool);
      } else {
        groups.push({ type: 'tools', tools: [tool] });
      }
    }
  }

  const remainingTools = (message.toolCalls ?? []).filter((t) => !renderedToolIds.has(t.id));
  if (remainingTools.length > 0) {
    groups.push({ type: 'tools', tools: remainingTools });
  }

  return groups.length > 0 ? groups : null;
}

function getMenuPlacement(trigger: HTMLElement): 'top' | 'bottom' {
  const triggerRect = trigger.getBoundingClientRect();
  let containerTop = 0;
  let containerBottom = window.innerHeight;
  let parent = trigger.parentElement;
  while (parent) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') {
      const rect = parent.getBoundingClientRect();
      containerTop = rect.top;
      containerBottom = rect.bottom;
      break;
    }
    parent = parent.parentElement;
  }
  const spaceBelow = containerBottom - triggerRect.bottom;
  const spaceAbove = triggerRect.top - containerTop;
  return spaceBelow < 130 && spaceAbove > spaceBelow ? 'top' : 'bottom';
}

export function MessageBubble({
  message,
  onSelectOption,
  onOpenLink,
  checkpoint,
  rewindDisabled = false,
  onRewind,
  delegations = [],
  childToolsByParent,
  subagents = [],
}: MessageBubbleProps) {
  const [showThinking, setShowThinking] = useState(false);
  const [copiedReply, setCopiedReply] = useState(false);
  const [showMessageMenu, setShowMessageMenu] = useState(false);
  const [menuPlacement, setMenuPlacement] = useState<'top' | 'bottom'>('bottom');
  const messageMenuRef = useRef<HTMLDivElement>(null);
  const copyTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current !== null) {
        window.clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!showMessageMenu) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!messageMenuRef.current?.contains(event.target as Node)) setShowMessageMenu(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowMessageMenu(false);
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [showMessageMenu]);

  const handleCopyReply = async () => {
    if (!message.text.trim()) return;
    try {
      await copyText(message.text);
    } catch {
      return;
    }
    setCopiedReply(true);
    if (copyTimeoutRef.current !== null) {
      window.clearTimeout(copyTimeoutRef.current);
    }
    copyTimeoutRef.current = window.setTimeout(() => {
      copyTimeoutRef.current = null;
      setCopiedReply(false);
    }, 1500);
  };

  if (isSupervisorMessage(message)) return <SupervisorMessage message={message} />;

  if (message.role === 'user') {
    const canCopy = Boolean(message.text.trim());
    const canRewind = Boolean(checkpoint && onRewind);
    const hasActions = canCopy || canRewind;

    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[85%] space-y-2 rounded-[26px] bg-[#222226] border border-white/[0.06] text-[#f4f4f5] px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words shadow-xs">
          {message.images && message.images.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {message.images.map((img, i) => (
                <img
                  key={`${img.name}-${i}`}
                  src={`data:${img.mimeType};base64,${img.dataBase64}`}
                  alt={img.name}
                  className="max-h-48 rounded-[20px] object-cover border border-white/10"
                />
              ))}
            </div>
          )}
          {message.text && <div><Linkify text={message.text} /></div>}
        </div>
        {hasActions && (
          <div ref={messageMenuRef} className="relative mt-1 flex items-center gap-1.5">
            {copiedReply && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/50 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                <Check className="w-3 h-3 text-emerald-400" />
                <span>Copied</span>
              </span>
            )}
            <button
              type="button"
              aria-label="Message options"
              aria-haspopup="menu"
              aria-expanded={showMessageMenu}
              onClick={(event) => {
                if (!showMessageMenu) {
                  setMenuPlacement(getMenuPlacement(event.currentTarget));
                }
                setShowMessageMenu((open) => !open);
              }}
              className="w-7 h-7 inline-flex items-center justify-center rounded-full border border-white/[0.08] bg-[#141417] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors active:scale-95"
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
            {showMessageMenu && (
              <div
                role="menu"
                className={`absolute right-0 ${menuPlacement === 'top' ? 'bottom-8' : 'top-8'} z-30 min-w-44 rounded-xl border border-white/[0.1] bg-[#1b1b1e] p-1 shadow-xl`}
              >
                {canCopy && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowMessageMenu(false);
                      void handleCopyReply();
                    }}
                    className="w-full flex items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-zinc-100 hover:bg-white/[0.06]"
                  >
                    <Copy className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
                    <span>Copy</span>
                  </button>
                )}
                {checkpoint && onRewind && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={rewindDisabled}
                    onClick={() => {
                      setShowMessageMenu(false);
                      onRewind(checkpoint);
                    }}
                    className="w-full flex items-start gap-2 rounded-lg px-3 py-2 text-left text-xs text-zinc-100 hover:bg-white/[0.06] disabled:opacity-40"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0 mt-0.5 text-zinc-400" />
                    <span className="block">
                      <span className="block">Rewind to here</span>
                      {checkpoint.filesChanged && (
                        <span className="block mt-0.5 text-[10px] text-zinc-500">
                          {checkpoint.filesChanged.length}{' '}
                          {checkpoint.filesChanged.length === 1 ? 'file' : 'files'} changed
                        </span>
                      )}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const childMap = childToolsByParent ?? collectChildTools([message]);
  const visibleToolCalls = (message.toolCalls ?? []).filter(
    (tool) => !tool.parentToolUseId && !isDelegateToolCovered(tool, delegations),
  );
  const renderGroups = buildRenderGroups({ ...message, toolCalls: visibleToolCalls });
  const hasVisibleContent =
    Boolean(message.thinking) ||
    Boolean(message.text.trim()) ||
    visibleToolCalls.length > 0 ||
    Boolean(message.usage) ||
    Boolean(message.questionOptions && message.questionOptions.length > 0);
  if (!hasVisibleContent) return null;

  return (
    <div className="space-y-2.5 text-[15px] leading-relaxed text-[#e4e4e7]">
      {message.thinking && (
        <div
          className={`${showThinking ? 'rounded-[24px]' : 'rounded-full'} overflow-hidden bg-[#111113] border border-zinc-800/70 text-xs`}
        >
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="w-full flex items-center gap-2 px-3 py-2 text-zinc-400 hover:text-zinc-200"
          >
            {showThinking ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <Brain className="w-3.5 h-3.5 text-zinc-500" />
            <span>Thinking</span>
          </button>
          {showThinking && (
            <div className="px-3 pb-2.5 text-zinc-400 whitespace-pre-wrap border-t border-zinc-800/60 pt-2">
              <Linkify text={message.thinking} />
            </div>
          )}
        </div>
      )}

      {renderGroups ? (
        renderGroups.map((group, idx) =>
          group.type === 'tools' ? (
            <div key={`tools-${group.tools[0].id}-${idx}`} className="space-y-1.5">
              {group.tools.map((tool) => (
                <ToolCallCard
                  key={tool.id}
                  tool={tool}
                  childTools={childMap.get(tool.id)}
                  trackedInPanel={isToolTrackedInPanel(tool, subagents)}
                />
              ))}
            </div>
          ) : (
            <MarkdownBlock key={`text-${idx}`} text={group.text} onOpenLink={onOpenLink} />
          ),
        )
      ) : (
        <>
          {visibleToolCalls.length > 0 && (
            <div className="space-y-1.5">
              {visibleToolCalls.map((tool) => (
                <ToolCallCard
                  key={tool.id}
                  tool={tool}
                  childTools={childMap.get(tool.id)}
                  trackedInPanel={isToolTrackedInPanel(tool, subagents)}
                />
              ))}
            </div>
          )}

          {message.text && <MarkdownBlock text={message.text} onOpenLink={onOpenLink} />}
        </>
      )}

      {message.text.trim() && (
        <div className="flex items-center pt-0.5">
          <button
            type="button"
            onClick={handleCopyReply}
            aria-label="Copy response"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors active:scale-95 ${
              copiedReply
                ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300'
                : 'bg-[#141417] border-white/[0.08] text-zinc-400 hover:text-zinc-100'
            }`}
          >
            {copiedReply ? (
              <Check className="w-3 h-3 text-emerald-400" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            <span>{copiedReply ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      )}

      {message.usage && <div className="text-[10.5px] text-zinc-500">{message.usage}</div>}

      {message.questionOptions && message.questionOptions.length > 0 && onSelectOption && (
        <div className="flex flex-wrap gap-2 pt-1">
          {message.questionOptions.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onSelectOption(opt.value)}
              className="rounded-full bg-amber-600/15 hover:bg-amber-600/25 border border-amber-500/40 px-3.5 py-2 text-xs font-medium text-amber-200 transition-colors"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
