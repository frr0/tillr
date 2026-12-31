import { useEffect, useRef, useState } from 'react';
import { Terminal as TerminalIcon, X, Loader2, RotateCcw } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { TillrClient, TerminalConnection } from '../api/client';

interface QuickTerminalSheetProps {
  client: TillrClient;
  cwd: string;
  projectName: string;
  onClose: () => void;
}

/**
 * Daemon terminal id per folder. Terminals outlive the sheet: closing it only detaches, so
 * reopening (or switching back to the chat) resumes the same shell with its screen replayed.
 */
const terminalIds = new Map<string, string>();

const THEME = {
  background: '#0d0d0d',
  foreground: '#cdcdcd',
  cursor: '#e4e4e7',
  cursorAccent: '#0d0d0d',
  selectionBackground: 'rgba(228, 228, 231, 0.25)',
  black: '#3f3f46',
  red: '#eb6f6f',
  green: '#68d391',
  yellow: '#f6c177',
  blue: '#74b3ff',
  magenta: '#cb98f5',
  cyan: '#67d4e0',
  white: '#e4e4e7',
  brightBlack: '#71717a',
  brightRed: '#fc8a8a',
  brightGreen: '#86efac',
  brightYellow: '#fde082',
  brightBlue: '#93c5fd',
  brightMagenta: '#ddb6fc',
  brightCyan: '#8ce8f2',
  brightWhite: '#fafafa',
};

/** Applies a one-shot Ctrl modifier to typed text (letters and the classic punctuation codes). */
export function applyCtrl(data: string): string {
  if (data.length !== 1) return data;
  const ch = data.toLowerCase();
  if (ch >= 'a' && ch <= 'z') return String.fromCharCode(ch.charCodeAt(0) - 96);
  const special: Record<string, string> = {
    '[': '\x1b',
    '\\': '\x1c',
    ']': '\x1d',
    ' ': '\x00',
    '/': '\x1f',
    '-': '\x1f',
  };
  return special[ch] ?? data;
}

type ExtraKey = { label: string; send?: (appCursor: boolean) => string; ctrl?: true };

const arrow = (c: string) => (appCursor: boolean) => (appCursor ? `\x1bO${c}` : `\x1b[${c}`);

const EXTRA_KEYS: ExtraKey[] = [
  { label: 'Esc', send: () => '\x1b' },
  { label: 'Tab', send: () => '\t' },
  { label: 'Ctrl', ctrl: true },
  { label: '^C', send: () => '\x03' },
  { label: '←', send: arrow('D') },
  { label: '↓', send: arrow('B') },
  { label: '↑', send: arrow('A') },
  { label: '→', send: arrow('C') },
  { label: '|', send: () => '|' },
  { label: '~', send: () => '~' },
  { label: '/', send: () => '/' },
  { label: '-', send: () => '-' },
];

function shortenPath(p: string): string {
  const m = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(p);
  return m ? `~${m[1] ?? ''}` : p;
}

export function QuickTerminalSheet({ client, cwd, projectName, onClose }: QuickTerminalSheetProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const connRef = useRef<TerminalConnection | null>(null);
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const [shellName, setShellName] = useState('shell');
  const [status, setStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>(
    'connecting',
  );
  const [exited, setExited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);

  const setCtrlActive = (on: boolean) => {
    ctrlRef.current = on;
    setCtrl(on);
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    setExited(false);
    setError(null);

    const term = new Terminal({
      fontFamily: '"JetBrains Mono", "Fira Code", ui-monospace, Menlo, monospace',
      fontSize: 12,
      cursorBlink: true,
      scrollback: 5000,
      theme: THEME,
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    const safeFit = () => {
      try {
        fit.fit();
      } catch {
        // Host not laid out yet.
      }
    };
    safeFit();

    const inputSub = term.onData((data) => {
      let out = data;
      if (ctrlRef.current) {
        out = applyCtrl(data);
        setCtrlActive(false);
      }
      connRef.current?.write(out);
    });
    const resizeSub = term.onResize(({ cols, rows }) => connRef.current?.resize(cols, rows));
    const observer = new ResizeObserver(() => safeFit());
    observer.observe(host);

    const attach = async () => {
      let id = terminalIds.get(cwd);
      try {
        if (id) {
          const info = await client.getTerminal(id).catch(() => null);
          if (!info || info.exited) {
            if (info) void client.killTerminal(id).catch(() => {});
            terminalIds.delete(cwd);
            id = undefined;
          } else {
            setShellName(info.shell);
          }
        }
        if (!id) {
          const info = await client.createTerminal({ cwd, cols: term.cols, rows: term.rows });
          id = info.id;
          terminalIds.set(cwd, id);
          setShellName(info.shell);
        }
      } catch (err) {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (disposed) return;
      const termId = id;
      connRef.current = client.connectTerminal(termId, {
        onData: (bytes) => term.write(bytes),
        onReplay: () => term.reset(),
        onExit: () => setExited(true),
        onLost: () => {
          terminalIds.delete(cwd);
          setExited(true);
        },
        onStatus: (s) => {
          if (!disposed) setStatus(s);
        },
      });
      connRef.current.resize(term.cols, term.rows);
      term.focus();
    };
    void attach();

    return () => {
      disposed = true;
      observer.disconnect();
      inputSub.dispose();
      resizeSub.dispose();
      connRef.current?.close();
      connRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [client, cwd, generation]);

  const restart = async () => {
    const id = terminalIds.get(cwd);
    terminalIds.delete(cwd);
    if (id) await client.killTerminal(id).catch(() => {});
    setGeneration((g) => g + 1);
  };

  const pressExtra = (key: ExtraKey) => {
    const term = termRef.current;
    if (!term) return;
    if (key.ctrl) {
      setCtrlActive(!ctrlRef.current);
    } else if (key.send) {
      setCtrlActive(false);
      connRef.current?.write(key.send(term.modes.applicationCursorKeysMode));
    }
    term.focus();
  };

  return (
    <div
      role="dialog"
      aria-label="Terminal"
      className="fixed inset-0 z-50 flex items-end bg-black/65 backdrop-blur-xs"
    >
      <div className="w-full h-[85%] flex flex-col rounded-t-card bg-code border-t border-default shadow-2xl safe-bottom overflow-hidden">
        <div className="pt-2 pb-1 bg-surface">
          <div className="w-10 h-1 rounded-full bg-accent-soft mx-auto" />
        </div>

        <div className="flex items-center justify-between gap-2 px-3.5 py-2 bg-surface border-b border-default">
          <div className="flex items-center gap-2 min-w-0">
            <TerminalIcon className="w-3.5 h-3.5 text-body shrink-0" />
            <span className="text-[11px] font-semibold tracking-wider text-primary uppercase shrink-0">
              {shellName}
            </span>
            <span
              title={cwd}
              className="text-[11px] text-muted font-mono truncate px-2 py-0.5 rounded-full bg-surface border border-default"
            >
              {shortenPath(cwd) || projectName}
            </span>
            {status !== 'connected' && !exited && !error && (
              <Loader2 className="w-3.5 h-3.5 text-body animate-spin shrink-0" />
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void restart()}
              aria-label="Restart shell"
              className="w-7 h-7 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close terminal"
              className="w-7 h-7 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="relative flex-1 min-h-0 px-1.5 pt-1.5">
          <div ref={hostRef} className="absolute inset-1.5" />
          {(exited || error) && (
            <div className="absolute inset-x-0 bottom-2 flex justify-center">
              <button
                type="button"
                onClick={() => void restart()}
                className="px-3 py-1.5 rounded-full text-[12px] bg-elevated text-body border border-strong"
              >
                {error ? `${error} — retry` : 'Shell exited — restart'}
              </button>
            </div>
          )}
        </div>

        {/* Extra keys missing from phone keyboards (vim, shell editing, history). */}
        <div className="flex gap-1 overflow-x-auto px-2 py-1.5 bg-surface border-t border-default">
          {EXTRA_KEYS.map((key) => (
            <button
              key={key.label}
              type="button"
              // Keep focus in the terminal so the soft keyboard stays open.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => pressExtra(key)}
              aria-pressed={key.ctrl ? ctrl : undefined}
              className={`shrink-0 min-w-[2.4rem] px-2 py-1.5 rounded-full font-mono text-[12px] border ${
                key.ctrl && ctrl
                  ? 'bg-accent text-on-accent border-strong'
                  : 'bg-surface text-body border-default active:bg-accent-soft'
              }`}
            >
              {key.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
