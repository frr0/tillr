import path from 'node:path';
import type { TillrMcpHost } from '../tillrMcp/host.js';
import type { ToolExecutor } from './agentLoop.js';
import type { DenyFilter } from './fsTools.js';
import { FS_TOOL_NAMES, FS_TOOL_SPECS, realToolPath, runFsTool } from './fsTools.js';
import { BASH_TOOL_SPEC, runBash } from './shellTool.js';

/** Subset of the helm host the gate needs; lets tests inject a fake. */
export type PermissionHost = Pick<TillrMcpHost, 'authorizeTool' | 'checkPolicy'>;

const GATED_TOOLS = new Set([...FS_TOOL_NAMES, 'Bash']);

function asArgs(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
}

/**
 * Canonical absolute paths (symlinks resolved) so the permission engine sees exactly what the tool will
 * touch, and the tool then operates on that same path. Returns an error string for invalid input.
 */
async function withResolvedPaths(
  workspace: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | string> {
  const out = { ...args };
  for (const key of ['file_path', 'path'] as const) {
    const v = out[key];
    if (v === undefined || (key === 'path' && name !== 'Glob' && name !== 'Grep')) continue;
    if (typeof v !== 'string' || v.length === 0) return `${key} must be a non-empty string`;
    out[key] = await realToolPath(workspace, v);
  }
  if ((name === 'Glob' || name === 'Grep') && out.path === undefined) out.path = await realToolPath(workspace, '.');
  return out;
}

/**
 * File and shell tools (Read/Write/Edit/Glob/Grep/Bash) for the native agent. Every call goes through
 * the session's permission policy (allow / deny / ask-the-user with session grants) before it runs.
 */
export function fsShellToolExecutor(host: PermissionHost, sessionId: string, workspace: string): ToolExecutor {
  const root = path.resolve(workspace);
  // Per-entry, non-interactive policy filter for Glob/Grep walks: denied entries are skipped, never prompted.
  const isDenied: DenyFilter = (abs, isDir) =>
    host.checkPolicy(sessionId, 'Read', { file_path: isDir ? path.join(abs, '.walk-probe') : abs }) === 'deny';
  return {
    specs: () => [...FS_TOOL_SPECS, BASH_TOOL_SPEC],
    async call(name, rawArgs, signal) {
      if (!GATED_TOOLS.has(name)) return { output: `Unknown tool: ${name}`, isError: true };
      let resolved: Record<string, unknown> | string;
      try {
        resolved = await withResolvedPaths(root, name, asArgs(rawArgs));
      } catch (err) {
        return { output: (err as Error).message, isError: true };
      }
      if (typeof resolved === 'string') return { output: resolved, isError: true };
      const args = resolved;
      const verdict = await host.authorizeTool(sessionId, name, args, signal);
      if (!verdict.allowed) {
        return { output: `Permission denied: ${verdict.reason ?? 'denied'}`, isError: true };
      }
      if (signal.aborted) return { output: 'Cancelled before the tool ran.', isError: true };
      return name === 'Bash' ? runBash(root, args, signal) : runFsTool(root, name, args, signal, isDenied);
    },
  };
}

/** Routes each call to the first executor that owns the tool name. */
export function compositeToolExecutor(...executors: ToolExecutor[]): ToolExecutor {
  const owner = new Map<string, ToolExecutor>();
  return {
    specs() {
      owner.clear();
      const specs = [];
      for (const ex of executors) {
        for (const s of ex.specs()) {
          if (owner.has(s.name)) continue;
          owner.set(s.name, ex);
          specs.push(s);
        }
      }
      return specs;
    },
    call(name, args, signal) {
      if (owner.size === 0) this.specs();
      const ex = owner.get(name);
      return ex
        ? ex.call(name, args, signal)
        : Promise.resolve({ output: `Unknown tool: ${name}`, isError: true });
    },
  };
}
