import { spawn } from 'node:child_process';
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

/** Keeps the head and tail of long output. */
export function truncateOutput(s: string, max = MAX_BASH_OUTPUT_CHARS): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n[... ${s.length - max} characters truncated ...]\n${s.slice(-half)}`;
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
    const child = spawn('bash', ['-lc', command], {
      cwd: workspace,
      detached: true, // own process group so the whole tree can be killed
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let reason: 'timeout' | 'abort' | null = null;
    // Keep only what we can print; avoids unbounded memory on chatty commands.
    const cap = MAX_BASH_OUTPUT_CHARS * 4;
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < cap) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < cap) stderr += d.toString('utf8');
    });
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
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
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const parts: string[] = [];
      if (spawnError) parts.push(`failed to start: ${spawnError.message}`);
      else if (reason === 'timeout') parts.push(`Timed out after ${timeoutMs}ms and was killed.`);
      else if (reason === 'abort') parts.push('Cancelled; the command was killed.');
      else parts.push(`exit code: ${code ?? `signal ${sig}`}`);
      if (stdout) parts.push(`stdout:\n${truncateOutput(stdout)}`);
      if (stderr) parts.push(`stderr:\n${truncateOutput(stderr)}`);
      resolve({ output: parts.join('\n'), isError: !!spawnError || reason !== null || code !== 0 });
    };
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
