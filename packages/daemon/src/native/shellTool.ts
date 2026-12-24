import { spawn } from 'node:child_process';
import { killProcessTree, resolveShell } from '../platform/shell.js';
import { StringDecoder } from 'node:string_decoder';
import type { ToolSpec } from './modelProvider.js';
import type { ToolResult } from './fsTools.js';

export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
export const MAX_BASH_TIMEOUT_MS = 600_000;
export const MAX_BASH_OUTPUT_CHARS = 30_000;

export const BASH_TOOL_SPEC: ToolSpec = {
  name: 'Bash',
  description: `Run a shell command in the workspace. Default timeout ${DEFAULT_BASH_TIMEOUT_MS / 1000}s (max ${MAX_BASH_TIMEOUT_MS / 1000}s, "timeout" in milliseconds). Output is truncated.`,
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' }, timeout: { type: 'number' } },
    required: ['command'],
  },
};

/** Bounded capture: keeps the head and a rolling tail of the stream plus the total length. */
class OutputBuffer {
  private head = '';
  private tail = '';
  private total = 0;
  private readonly dec = new StringDecoder('utf8');
  private readonly half: number;

  constructor(max: number) {
    this.half = Math.floor(max / 2);
  }

  write(chunk: Buffer): void {
    this.push(this.dec.write(chunk));
  }

  private push(text: string): void {
    this.total += text.length;
    let rest = text;
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    if (rest) this.tail = (this.tail + rest).slice(-this.half);
  }

  toString(): string {
    this.push(this.dec.end());
    const dropped = this.total - this.head.length - this.tail.length;
    return dropped > 0
      ? `${this.head}\n[... ${dropped} characters truncated ...]\n${this.tail}`
      : this.head + this.tail;
  }
}

export async function runBash(
  workspace: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) return { output: 'command is required', isError: true };
  const requested = typeof args.timeout === 'number' && args.timeout > 0 ? args.timeout : DEFAULT_BASH_TIMEOUT_MS;
  const timeoutMs = Math.min(requested, MAX_BASH_TIMEOUT_MS);
  if (signal.aborted) return { output: 'Cancelled before the command ran.', isError: true };

  return new Promise<ToolResult>((resolve) => {
    const shell = resolveShell();
    const child = spawn(shell.command, [...shell.args, command], {
      cwd: workspace,
      windowsHide: true,
      detached: process.platform !== 'win32', // own process group so the whole tree can be killed (taskkill /T on Windows)
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = new OutputBuffer(MAX_BASH_OUTPUT_CHARS);
    const stderr = new OutputBuffer(MAX_BASH_OUTPUT_CHARS);
    let settled = false;
    let reason: 'timeout' | 'abort' | null = null;
    child.stdout.on('data', (d: Buffer) => stdout.write(d));
    child.stderr.on('data', (d: Buffer) => stderr.write(d));
    const killGroup = () => killProcessTree(child);
    const timer = setTimeout(() => {
      reason = 'timeout';
      killGroup();
    }, timeoutMs);
    const onAbort = () => {
      reason = 'abort';
      killGroup();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null, sig: NodeJS.Signals | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const parts: string[] = [];
      if (spawnError) parts.push(`failed to start: ${spawnError.message}`);
      else if (reason === 'timeout') parts.push(`Timed out after ${timeoutMs}ms and was killed.`);
      else if (reason === 'abort') parts.push('Cancelled; the command was killed.');
      else parts.push(`exit code: ${code ?? `signal ${sig}`}`);
      const out = stdout.toString();
      const err = stderr.toString();
      if (out) parts.push(`stdout:\n${out}`);
      if (err) parts.push(`stderr:\n${err}`);
      resolve({ output: parts.join('\n'), isError: !!spawnError || reason !== null || code !== 0 });
    };
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
