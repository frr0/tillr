import path from 'node:path';
import type { HelmMcpHost } from '../helmMcp/host.js';
import type { ToolExecutor } from './agentLoop.js';
import { FS_TOOL_NAMES, FS_TOOL_SPECS, resolveToolPath, runFsTool } from './fsTools.js';
import { BASH_TOOL_SPEC, runBash } from './shellTool.js';

/** Subset of the helm host the gate needs; lets tests inject a fake. */
export type PermissionHost = Pick<HelmMcpHost, 'authorizeTool'>;

const GATED_TOOLS = new Set([...FS_TOOL_NAMES, 'Bash']);

function asArgs(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
}

/** Absolute paths so the permission engine sees exactly what the tool will touch. */
function withResolvedPaths(workspace: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  if (typeof out.file_path === 'string') out.file_path = resolveToolPath(workspace, out.file_path);
  if (name === 'Glob' || name === 'Grep') {
    out.path = resolveToolPath(workspace, typeof out.path === 'string' ? out.path : '.');
  }
  return out;
}

/**
 * File and shell tools (Read/Write/Edit/Glob/Grep/Bash) for the native agent. Every call goes through
 * the session's permission policy (allow / deny / ask-the-user with session grants) before it runs.
 */
export function fsShellToolExecutor(host: PermissionHost, sessionId: string, workspace: string): ToolExecutor {
  const root = path.resolve(workspace);
  return {
    specs: () => [...FS_TOOL_SPECS, BASH_TOOL_SPEC],
    async call(name, rawArgs, signal) {
      if (!GATED_TOOLS.has(name)) return { output: `Unknown tool: ${name}`, isError: true };
      const args = withResolvedPaths(root, name, asArgs(rawArgs));
      const verdict = await host.authorizeTool(sessionId, name, args, signal);
      if (!verdict.allowed) {
        return { output: `Permission denied: ${verdict.reason ?? 'denied'}`, isError: true };
      }
      if (signal.aborted) return { output: 'Cancelled before the tool ran.', isError: true };
      return name === 'Bash' ? runBash(root, args, signal) : runFsTool(root, name, args, signal);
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
