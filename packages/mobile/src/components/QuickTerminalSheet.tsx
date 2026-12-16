import { useEffect, useRef, useState } from 'react';
import { Terminal, X, Loader2 } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';

interface QuickTerminalSheetProps {
  client: ShellGuiClient;
  cwd: string;
  projectName: string;
  onClose: () => void;
}

interface CommandEntry {
  id: number;
  prompt: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface AnsiSpan {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const ANSI_BASE: Record<number, string> = {
  0: '#484744',
  1: '#eb6f6f',
  2: '#68d391',
  3: '#f6c177',
  4: '#74b3ff',
  5: '#cb98f5',
  6: '#67d4e0',
  7: '#e4e3dd',
};

const ANSI_BRIGHT: Record<number, string> = {
  0: '#807e78',
  1: '#fc8a8a',
  2: '#86efac',
  3: '#fde082',
  4: '#93c5fd',
  5: '#ddb6fc',
  6: '#8ce8f2',
  7: '#f8f7f2',
};

function ansi256(n: number): string {
  if (n < 8) return ANSI_BASE[n] ?? '#e4e3dd';
  if (n < 16) return ANSI_BRIGHT[n - 8] ?? '#f8f7f2';
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const m = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${m(r)}, ${m(g)}, ${m(b)})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/** Parses ANSI SGR escape sequences into styled spans and strips non-SGR CSI/OSC sequences. */
function parseAnsi(input: string): AnsiSpan[] {
  // Handle \r overwrites line-by-line (progress bars)
  const normalized = input
    .split('\n')
    .map((line) => {
      const idx = line.lastIndexOf('\r');
      return idx >= 0 ? line.slice(idx + 1) : line;
    })
    .join('\n');

  const spans: AnsiSpan[] = [];
  let fg: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;

  let i = 0;
  let segStart = 0;
  const len = normalized.length;

  const pushSeg = (slice: string) => {
    if (!slice) return;
    spans.push({ text: slice, color: fg, bold, dim, italic, underline });
  };

  while (i < len) {
    if (normalized.charCodeAt(i) === 0x1b && i + 1 < len) {
      pushSeg(normalized.slice(segStart, i));
      const next = normalized[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < len) {
          const code = normalized.charCodeAt(j);
          if (code >= 0x40 && code <= 0x7e) break;
          j++;
        }
        if (j < len) {
          if (normalized[j] === 'm') {
            const raw = normalized.slice(i + 2, j);
            const nums = raw === '' ? [0] : raw.split(';').map((p) => Number.parseInt(p, 10) || 0);
            for (let k = 0; k < nums.length; k++) {
              const n = nums[k];
              if (n === 0) {
                fg = undefined;
                bold = false;
                dim = false;
                italic = false;
                underline = false;
              } else if (n === 1) {
                bold = true;
                dim = false;
              } else if (n === 2) {
                dim = true;
              } else if (n === 3) {
                italic = true;
              } else if (n === 4) {
                underline = true;
              } else if (n === 22) {
                bold = false;
                dim = false;
              } else if (n === 23) {
                italic = false;
              } else if (n === 24) {
                underline = false;
              } else if (n >= 30 && n <= 37) {
                fg = ANSI_BASE[n - 30];
              } else if (n === 39) {
                fg = undefined;
              } else if (n >= 90 && n <= 97) {
                fg = ANSI_BRIGHT[n - 90];
              } else if (n === 38 && k + 2 < nums.length && nums[k + 1] === 5) {
                fg = ansi256(Math.max(0, Math.min(255, nums[k + 2])));
                k += 2;
              } else if (n === 38 && k + 4 < nums.length && nums[k + 1] === 2) {
                fg = `rgb(${nums[k + 2]}, ${nums[k + 3]}, ${nums[k + 4]})`;
                k += 4;
              }
            }
          }
          i = j + 1;
          segStart = i;
          continue;
        }
      } else if (next === ']') {
        let j = i + 2;
        while (j < len) {
          if (normalized.charCodeAt(j) === 0x07) {
            j++;
            break;
          }
          if (normalized.charCodeAt(j) === 0x1b && j + 1 < len && normalized[j + 1] === '\\') {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        segStart = i;
        continue;
      }
    }
    i++;
  }

  pushSeg(normalized.slice(segStart));
  return spans;
}

function AnsiText({ text, className = '' }: { text: string; className?: string }) {
  const spans = parseAnsi(text);
  return (
    <span className={className}>
      {spans.map((s, idx) => (
        <span
          key={idx}
          style={{
            color: s.color,
            fontWeight: s.bold ? 600 : undefined,
            opacity: s.dim ? 0.65 : undefined,
            fontStyle: s.italic ? 'italic' : undefined,
            textDecoration: s.underline ? 'underline' : undefined,
          }}
        >
          {s.text}
        </span>
      ))}
    </span>
  );
}

function splitPromptLines(prompt: string): { top: string | null; inline: string } {
  const trimmed = prompt.replace(/^\n+/, '');
  const idx = trimmed.lastIndexOf('\n');
  if (idx === -1) return { top: null, inline: trimmed };
  const top = trimmed.slice(0, idx);
  const inline = trimmed.slice(idx + 1);
  return { top: top.length > 0 ? top : null, inline };
}

function shortenPath(p: string): string {
  return p.replace(/^\/home\/[^/]+/, '~');
}

export function QuickTerminalSheet({
  client,
  cwd: initialCwd,
  projectName,
  onClose,
}: QuickTerminalSheetProps) {
  const [cwd, setCwd] = useState(initialCwd);
  const [shellName, setShellName] = useState('zsh');
  const [prompt, setPrompt] = useState(
    `\x1b[1;36m${projectName}\x1b[0m \x1b[1;32m❯\x1b[0m `,
  );
  const [command, setCommand] = useState('');
  const [running, setRunning] = useState(false);
  const [entries, setEntries] = useState<CommandEntry[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const [historyDraft, setHistoryDraft] = useState('');

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
  };

  useEffect(() => {
    let cancelled = false;
    client
      .getTerminalPrompt(initialCwd)
      .then((res) => {
        if (cancelled) return;
        setCwd(res.cwd);
        setPrompt(res.prompt);
        setShellName(res.shell || 'zsh');
      })
      .catch(() => {
        // Keep fallback prompt if daemon is older
      });
    inputRef.current?.focus();
    return () => {
      cancelled = true;
    };
  }, [client, initialCwd]);

  const runCmd = async (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || running) return;

    setCommand('');
    setHistoryIdx(null);
    setHistoryDraft('');
    setHistory((prev) => (prev[prev.length - 1] === trimmed ? prev : [...prev.slice(-199), trimmed]));

    if (trimmed === 'clear' || trimmed === 'cls') {
      setEntries([]);
      inputRef.current?.focus();
      return;
    }

    const promptSnapshot = prompt;
    setRunning(true);
    scrollToBottom();
    try {
      const res = await client.execCommand({ cwd, command: trimmed, ansi: true });
      if (res.cwd) setCwd(res.cwd);
      if (res.prompt) setPrompt(res.prompt);
      if (res.shell) setShellName(res.shell);
      setEntries((prev) => [
        ...prev,
        {
          id: Date.now(),
          prompt: promptSnapshot,
          command: trimmed,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
        },
      ]);
    } catch (err) {
      setEntries((prev) => [
        ...prev,
        {
          id: Date.now(),
          prompt: promptSnapshot,
          command: trimmed,
          stdout: '',
          stderr: (err as Error).message || 'Command failed',
          exitCode: 1,
        },
      ]);
    } finally {
      setRunning(false);
      scrollToBottom();
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runCmd(command);
    } else if (e.key === 'ArrowUp') {
      if (history.length === 0) return;
      e.preventDefault();
      if (historyIdx === null) {
        setHistoryDraft(command);
        const idx = history.length - 1;
        setHistoryIdx(idx);
        setCommand(history[idx]);
      } else if (historyIdx > 0) {
        const next = historyIdx - 1;
        setHistoryIdx(next);
        setCommand(history[next]);
      }
    } else if (e.key === 'ArrowDown') {
      if (historyIdx === null) return;
      e.preventDefault();
      if (historyIdx + 1 < history.length) {
        const next = historyIdx + 1;
        setHistoryIdx(next);
        setCommand(history[next]);
      } else {
        setHistoryIdx(null);
        setCommand(historyDraft);
      }
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      setEntries([]);
    }
  };

  const livePrompt = splitPromptLines(prompt);

  return (
    <div
      role="dialog"
      aria-label="Terminal"
      className="fixed inset-0 z-50 flex items-end bg-black/65 backdrop-blur-xs"
    >
      <div className="w-full h-[85%] flex flex-col rounded-t-3xl bg-[#0e0e0d] border-t border-white/[0.08] shadow-2xl safe-bottom overflow-hidden">
        <div className="pt-2 pb-1 bg-[#181816]">
          <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
        </div>

        {/* Compact VS Code-style header */}
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 bg-[#181816] border-b border-white/[0.06]">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-[#d97757] shrink-0" />
            <span className="text-[11px] font-semibold tracking-wider text-[#f4f3ee] uppercase shrink-0">
              {shellName}
            </span>
            <span className="text-[11px] text-zinc-400 font-mono truncate px-2 py-0.5 rounded-full bg-[#1f1e1c] border border-white/[0.06]">
              {shortenPath(cwd)}
            </span>
            {running && <Loader2 className="w-3.5 h-3.5 text-[#d97757] animate-spin shrink-0" />}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                setEntries([]);
                inputRef.current?.focus();
              }}
              className="px-2 py-1 rounded-md text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close terminal"
              className="w-7 h-7 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Native-style inline terminal body */}
        <div
          ref={scrollRef}
          onClick={() => inputRef.current?.focus()}
          className="flex-1 overflow-y-auto px-3.5 py-2.5 font-mono text-[12.5px] leading-relaxed text-[#e4e3dd] cursor-text"
        >
          {entries.map((entry, idx) => {
            const parts = splitPromptLines(entry.prompt);
            return (
              <div key={entry.id} className={idx > 0 ? 'mt-2.5' : ''}>
                {parts.top && (
                  <div className="whitespace-pre-wrap break-words">
                    <AnsiText text={parts.top} />
                  </div>
                )}
                <div className="flex flex-wrap items-baseline gap-x-0">
                  <AnsiText text={parts.inline} className="whitespace-pre" />
                  <span className="text-[#f5f4ef] break-all">{entry.command}</span>
                  {entry.exitCode !== 0 && (
                    <span className="ml-2 text-[10.5px] text-red-400">exit {entry.exitCode}</span>
                  )}
                </div>
                {entry.stdout && (
                  <pre className="whitespace-pre-wrap break-words mt-0.5 font-mono">
                    <AnsiText text={entry.stdout} />
                  </pre>
                )}
                {entry.stderr && (
                  <pre className="whitespace-pre-wrap break-words mt-0.5 font-mono text-[#eba59b]">
                    <AnsiText text={entry.stderr} />
                  </pre>
                )}
              </div>
            );
          })}

          {/* Inline live prompt directly at cursor */}
          {!running && (
            <div className={entries.length > 0 ? 'mt-2.5' : ''}>
              {livePrompt.top && (
                <div className="whitespace-pre-wrap break-words">
                  <AnsiText text={livePrompt.top} />
                </div>
              )}
              <div className="flex items-center">
                <AnsiText text={livePrompt.inline} className="whitespace-pre shrink-0" />
                <input
                  ref={inputRef}
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  onKeyDown={handleKeyDown}
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Shell command"
                  className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[#f5f4ef] font-mono text-[12.5px] p-0 m-0"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
