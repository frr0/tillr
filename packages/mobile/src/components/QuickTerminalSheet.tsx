import { useRef, useState } from 'react';
import { Play, Terminal, X, Loader2 } from 'lucide-react';
import type { ShellGuiClient } from '../api/client';

interface QuickTerminalSheetProps {
  client: ShellGuiClient;
  cwd: string;
  projectName: string;
  onClose: () => void;
}

interface CommandEntry {
  id: number;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

const QUICK_CMDS = ['git status', 'git diff --stat', 'ls -la', 'npm test'];

export function QuickTerminalSheet({
  client,
  cwd,
  projectName,
  onClose,
}: QuickTerminalSheetProps) {
  const [command, setCommand] = useState('');
  const [running, setRunning] = useState(false);
  const [entries, setEntries] = useState<CommandEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);

  const runCmd = async (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || running) return;
    setCommand('');
    setRunning(true);
    try {
      const res = await client.execCommand({ cwd, command: trimmed });
      setEntries((prev) => [
        ...prev,
        { id: Date.now(), command: trimmed, ...res },
      ]);
    } catch (err) {
      setEntries((prev) => [
        ...prev,
        {
          id: Date.now(),
          command: trimmed,
          stdout: '',
          stderr: (err as Error).message || 'Command failed',
          exitCode: 1,
          durationMs: 0,
        },
      ]);
    } finally {
      setRunning(false);
      setTimeout(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      }, 20);
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Quick Terminal"
      className="fixed inset-0 z-50 flex items-end bg-black/65 backdrop-blur-xs"
    >
      <div className="w-full h-[78%] flex flex-col rounded-t-3xl bg-[#161614] border-t border-white/[0.08] shadow-2xl safe-bottom">
        <div className="pt-2.5 pb-1">
          <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto" />
        </div>

        <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/[0.06]">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-4 h-4 text-[#d97757] shrink-0" />
            <span className="text-sm font-semibold text-[#f4f3ee]">Terminal</span>
            <span className="text-xs text-zinc-500 font-mono truncate">{projectName}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close terminal"
            className="w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 px-3.5 py-2 overflow-x-auto border-b border-white/[0.05]">
          {QUICK_CMDS.map((cmd) => (
            <button
              key={cmd}
              type="button"
              disabled={running}
              onClick={() => runCmd(cmd)}
              className="shrink-0 rounded-full bg-[#21201e] hover:bg-[#2a2926] border border-white/[0.06] px-3 py-1 text-[11px] font-mono text-zinc-300 disabled:opacity-50"
            >
              {cmd}
            </button>
          ))}
        </div>

        <div ref={scrollRef} className="flex-1 overflow-y-auto p-3.5 space-y-3 font-mono text-xs">
          {entries.length === 0 ? (
            <div className="text-zinc-500 text-center py-10">
              Run a quick shell command in <span className="text-zinc-300">{projectName}</span>.
            </div>
          ) : (
            entries.map((entry) => (
              <div key={entry.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[#e8967a] truncate">
                    <span className="text-zinc-500 mr-1.5">$</span>
                    {entry.command}
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] shrink-0 ${
                      entry.exitCode === 0
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-red-500/15 text-red-300'
                    }`}
                  >
                    exit {entry.exitCode}
                  </span>
                </div>
                {entry.stdout && (
                  <pre className="rounded-[20px] bg-[#0e0e0d] border border-white/[0.05] p-3 text-zinc-200 overflow-x-auto whitespace-pre-wrap break-words">
                    {entry.stdout}
                  </pre>
                )}
                {entry.stderr && (
                  <pre className="rounded-[20px] bg-red-950/30 border border-red-500/20 p-3 text-red-300 overflow-x-auto whitespace-pre-wrap break-words">
                    {entry.stderr}
                  </pre>
                )}
              </div>
            ))
          )}
          {running && (
            <div className="flex items-center gap-2 text-zinc-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#d97757]" />
              <span>Running...</span>
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            runCmd(command);
          }}
          className="border-t border-white/[0.06] px-3 py-2.5 flex items-center gap-2"
        >
          <input
            type="text"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder="Run command..."
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="flex-1 rounded-full bg-[#21201e] border border-white/[0.08] px-3.5 py-2.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60"
          />
          <button
            type="submit"
            disabled={running || !command.trim()}
            aria-label="Run command"
            className="w-10 h-10 rounded-full bg-[#d97757] hover:bg-[#e08364] disabled:bg-zinc-800 disabled:text-zinc-600 flex items-center justify-center text-white shrink-0"
          >
            <Play className="w-4 h-4 fill-current" />
          </button>
        </form>
      </div>
    </div>
  );
}
