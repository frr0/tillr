import { type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImageAttachment, StreamEventPayload } from '@tillr/shared';
import { tillrEnv } from '../legacy.js';
import { codexNativeMcpIds, toCodexMcpConfig, tomlString, tomlStringArray } from '../managedMcp.js';
import { disabledSharedSkillEntries } from '../sharedSkills.js';
import { NdjsonLineSplitter } from './ndjsonLineSplitter.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';
import { spawnCommand } from '../platform/spawnCommand.js';
import { killChild } from '../platform/shell.js';

export type EnvProvider = () => Record<string, string | undefined>;

const defaultEnv: EnvProvider = () => ({ ...process.env, FORCE_COLOR: '0' });

export function resolveCodexBinary(): string {
  const fromEnv = tillrEnv('CODEX_BIN')?.trim();
  return fromEnv || 'codex';
}

type Json = Record<string, any>;

function assertSafeArg(name: string, value: string): void {
  if (!value || value.startsWith('-') || /[\s\0-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid Codex ${name}`);
  }
}

function saveImagesToTmp(images: ImageAttachment[]): { dir: string; paths: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-codex-'));
  try {
    const paths = images.map((img, idx) => {
      const ext = img.mimeType.includes('png') ? '.png' : img.mimeType.includes('webp') ? '.webp' : '.jpg';
      const base = img.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || `image_${idx}`;
      const file = path.join(dir, `${idx}-${base}${base.endsWith(ext) ? '' : ext}`);
      fs.writeFileSync(file, Buffer.from(img.dataBase64, 'base64'), { mode: 0o600 });
      return file;
    });
    return { dir, paths };
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) =>
        entry && typeof entry === 'object' && 'text' in entry
          ? String((entry as { text: unknown }).text)
          : JSON.stringify(entry),
      )
      .join('\n');
  }
  return value == null ? '' : JSON.stringify(value);
}

function compact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n);
}

function formatErrorMessage(raw: string, code: number | null): string {
  const trimmed = raw.trim();
  if (/not logged in|unauthorized|invalid_api_key|api key|401/i.test(trimmed)) {
    return `Codex authentication failed: ${trimmed}`;
  }
  if (/subscription|quota|rate limit|billing|insufficient_quota|plan/i.test(trimmed)) {
    return `Codex account/quota error: ${trimmed}`;
  }
  return trimmed || `codex exited with code ${code}`;
}

export class CodexAdapter implements AgentAdapter {
  readonly agent = 'codex' as const;

  constructor(
    private readonly getEnv: EnvProvider = defaultEnv,
    private readonly homeDir?: string,
  ) {}

  /** Per-run switches for disabled shared items the user's codex config would still load. */
  private disabledArgs(opts: SpawnOptions): string[] {
    const args: string[] = [];
    if (opts.disabledMcps?.length) {
      const env = this.getEnv();
      const codexHome = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
      const native = codexNativeMcpIds(codexHome, opts.cwd);
      for (const id of opts.disabledMcps) {
        if (native.has(id)) args.push('-c', `mcp_servers.${id}.enabled=false`);
      }
    }
    const disabledSkills = [...(opts.disabledSkills ?? []), ...(opts.chatDisabledSkillIds ?? [])];
    if (disabledSkills.length > 0) {
      // By path, so an own codex skill with the same name stays on.
      const entries = disabledSharedSkillEntries(this.homeDir, disabledSkills).map(
        (s) => `{path=${tomlString(path.join(s.path, 'SKILL.md'))},enabled=false}`,
      );
      if (entries.length > 0) args.push('-c', `skills.config=[${entries.join(',')}]`);
    }
    return args;
  }

  /** Arguments of one turn, with image flags before `--` and without the trailing `-` stdin marker. */
  buildArgs(opts: SpawnOptions, imagePaths: string[] = []): string[] {
    if (opts.model !== undefined) assertSafeArg('model', opts.model);
    if (opts.conversationId !== undefined) assertSafeArg('conversationId', opts.conversationId);
    const imgFlags = imagePaths.flatMap((p) => ['-i', p]);
    const policy = opts.permissionPolicy;
    // Codex exec has no per-path deny rules; secret-path denies from the policy cannot be enforced here.
    const sandbox =
      opts.permissionMode === 'plan' || policy?.preset === 'strict'
        ? 'read-only'
        : opts.permissionMode === 'bypassPermissions' || policy?.preset === 'bypass'
          ? 'danger-full-access'
          : 'workspace-write';
    const permissionConfigArgs = ['-c', 'approval_policy="never"'];
    if (sandbox === 'workspace-write') {
      permissionConfigArgs.push('-c', 'sandbox_workspace_write.network_access=false');
    }
    const managed = !opts.safeMode && opts.managedMcp ? toCodexMcpConfig(opts.managedMcp) : undefined;
    // Keep injected MCP secrets out of the environment inherited by codex's shell tool.
    const managedConfigArgs = managed
      ? [
          ...managed.args,
          ...(managed.excludeEnv.length > 0
            ? ['-c', `shell_environment_policy.exclude=${tomlStringArray(managed.excludeEnv)}`]
            : []),
        ]
      : [];
    const tillrConfigArgs = opts.tillrMcp
      ? [
          '-c',
          `mcp_servers.tillr.url=${JSON.stringify(opts.tillrMcp.url)}`,
          '-c',
          `mcp_servers.tillr.bearer_token_env_var=${JSON.stringify('TILLR_MCP_TOKEN')}`,
          '-c',
          `mcp_servers.tillr.default_tools_approval_mode=${JSON.stringify('approve')}`,
          // Browser calls wait for the user's consent.
          ...(opts.tillrMcp.browserTools ? ['-c', 'mcp_servers.tillr.tool_timeout_sec=600'] : []),
        ]
      : [];
    const skillArgs = opts.disableSkills || opts.safeMode ? ['-c', 'skills.include_instructions=false'] : [];
    const mcpConfigArgs = [...skillArgs, ...this.disabledArgs(opts), ...managedConfigArgs, ...tillrConfigArgs];
    if (opts.conversationId) {
      const args = ['exec', 'resume', '--json', '--skip-git-repo-check'];
      if (opts.model) args.push('-m', opts.model);
      args.push('-c', `sandbox_mode=${JSON.stringify(sandbox)}`, ...permissionConfigArgs);
      args.push(...imgFlags, ...mcpConfigArgs, '--', opts.conversationId);
      return args;
    }
    const args = ['exec', '--json', '--skip-git-repo-check', '--color', 'never'];
    if (opts.model) args.push('-m', opts.model);
    args.push('-C', opts.cwd, '-s', sandbox, ...permissionConfigArgs, ...imgFlags, ...mcpConfigArgs, '--');
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnCodexProcess(
      opts.binary ?? resolveCodexBinary(),
      opts,
      (o, imagePaths) => this.buildArgs(o, imagePaths),
      this.getEnv,
    );
  }
}

/**
 * One `codex exec` process per turn; the object stays alive between turns, remembers the thread id
 * (for `codex exec resume`), and only reports an exit once killed or when a turn crashes.
 */
export function spawnCodexProcess(
  binary: string,
  opts: SpawnOptions,
  buildArgs: (opts: SpawnOptions, imagePaths?: string[]) => string[],
  getEnv: EnvProvider = defaultEnv,
): AgentProcess {
  const eventListeners = new Set<(ev: StreamEventPayload) => void>();
  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void
  >();
  const pending: Array<{ text: string; images?: ImageAttachment[] }> = [];
  let sessionId = opts.conversationId;
  let announcedSession = false;
  let child: ChildProcess | null = null;
  let running = false;
  let cancelled = false;
  let killed = false;
  let exited = false;

  const emit = (ev: StreamEventPayload) => {
    for (const cb of eventListeners) cb(ev);
  };

  const notifyExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
    syntheticError = false,
  ) => {
    if (exited) return;
    exited = true;
    for (const cb of exitListeners) cb(code, signal, syntheticError);
  };

  const runTurn = (text: string, images?: ImageAttachment[]) => {
    running = true;
    cancelled = false;
    let sawError = false;
    let emittedText = false;
    let emittedThinking = false;
    const itemTextEmitted = new Map<string, string>();
    const itemThinkingEmitted = new Map<string, string>();
    const emittedTools = new Set<string>();
    const completedTools = new Set<string>();
    let tokens = { input: 0, output: 0, cached: 0 };
    let stderr = '';
    let tmpDir: string | undefined;
    const splitter = new NdjsonLineSplitter();

    const emitError = (message: string) => {
      sawError = true;
      emit({ type: 'error', message });
    };

    const emitItemTextDelta = (
      id: string,
      fullText: string,
      store: Map<string, string>,
      type: 'text_delta' | 'thinking_delta',
    ) => {
      if (!fullText) return;
      const prev = store.get(id);
      if (prev === fullText) return;
      let delta: string;
      if (prev !== undefined && fullText.startsWith(prev)) {
        delta = fullText.slice(prev.length);
      } else if (prev === undefined) {
        const alreadyEmitted = type === 'text_delta' ? emittedText : emittedThinking;
        delta = (alreadyEmitted ? '\n\n' : '') + fullText;
      } else {
        delta = fullText;
      }
      store.set(id, fullText);
      if (!delta) return;
      if (type === 'text_delta') emittedText = true;
      else emittedThinking = true;
      emit({ type, text: delta });
    };

    const handleItem = (phase: string, item: Json) => {
      const id = String(item.id ?? `codex-item-${Date.now()}`);
      switch (item.type) {
        case 'agent_message': {
          const msgText = typeof item.text === 'string' ? item.text : '';
          emitItemTextDelta(id, msgText, itemTextEmitted, 'text_delta');
          break;
        }
        case 'reasoning': {
          const rawText =
            typeof item.text === 'string'
              ? item.text
              : Array.isArray(item.summary)
                ? item.summary.filter((s: unknown) => typeof s === 'string').join('\n')
                : '';
          emitItemTextDelta(id, rawText, itemThinkingEmitted, 'thinking_delta');
          break;
        }
        case 'command_execution': {
          if (!emittedTools.has(id)) {
            emittedTools.add(id);
            emit({
              type: 'tool_use',
              id,
              name: 'command_execution',
              input: { command: String(item.command ?? '') },
            });
          }
          if (phase === 'item.completed' && !completedTools.has(id)) {
            completedTools.add(id);
            const isError =
              (typeof item.exit_code === 'number' && item.exit_code !== 0) ||
              item.status === 'failed';
            emit({
              type: 'tool_result',
              id,
              output: stringifyOutput(item.aggregated_output ?? item.output ?? ''),
              ...(isError ? { isError: true } : {}),
            });
          }
          break;
        }
        case 'mcp_tool_call': {
          const name =
            item.server && item.tool
              ? `${item.server}.${item.tool}`
              : String(item.tool ?? item.server ?? 'mcp_tool_call');
          if (!emittedTools.has(id)) {
            emittedTools.add(id);
            emit({
              type: 'tool_use',
              id,
              name,
              input: item.arguments ?? item.input ?? {},
            });
          }
          if (phase === 'item.completed' && !completedTools.has(id)) {
            completedTools.add(id);
            const hasErr = Boolean(item.error) || item.status === 'failed';
            const errText =
              item.error && typeof item.error === 'object'
                ? String(item.error.message ?? JSON.stringify(item.error))
                : stringifyOutput(item.error);
            const output = hasErr
              ? errText
              : stringifyOutput(item.result?.content ?? item.result ?? '');
            emit({
              type: 'tool_result',
              id,
              output,
              ...(hasErr ? { isError: true } : {}),
            });
          }
          break;
        }
        case 'file_change': {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          if (!emittedTools.has(id)) {
            emittedTools.add(id);
            emit({
              type: 'tool_use',
              id,
              name: 'file_change',
              input: { changes },
            });
          }
          if (phase === 'item.completed' && !completedTools.has(id)) {
            completedTools.add(id);
            const summary = changes
              .map((c: Json) => `${String(c?.kind ?? 'update')}: ${String(c?.path ?? '')}`.trim())
              .filter(Boolean)
              .join('\n');
            const isError = item.status === 'failed';
            emit({
              type: 'tool_result',
              id,
              output: summary,
              ...(isError ? { isError: true } : {}),
            });
          }
          break;
        }
        case 'error': {
          const msg =
            typeof item.message === 'string'
              ? item.message
              : typeof item.error?.message === 'string'
                ? item.error.message
                : 'codex item error';
          emitError(msg);
          break;
        }
        default:
          break;
      }
    };

    const handleLine = (line: string) => {
      let obj: Json;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (!obj || typeof obj !== 'object') return;
      switch (obj.type) {
        case 'thread.started': {
          const tid = typeof obj.thread_id === 'string' ? obj.thread_id : '';
          if (tid) {
            sessionId = tid;
            if (!announcedSession) {
              announcedSession = true;
              emit({ type: 'session_started', sessionId: tid, conversationId: tid });
            }
          }
          break;
        }
        case 'item.started':
        case 'item.updated':
        case 'item.completed': {
          if (obj.item && typeof obj.item === 'object') {
            handleItem(obj.type, obj.item as Json);
          }
          break;
        }
        case 'turn.completed': {
          const u: Json = obj.usage ?? {};
          tokens.input += Number(u.input_tokens) || 0;
          tokens.cached += Number(u.cached_input_tokens) || 0;
          tokens.output += Number(u.output_tokens) || 0;
          break;
        }
        case 'turn.failed': {
          const err = obj.error;
          const msg =
            typeof err === 'string'
              ? err
              : typeof err?.message === 'string'
                ? err.message
                : 'codex turn failed';
          emitError(msg);
          break;
        }
        case 'error': {
          const msg =
            typeof obj.message === 'string'
              ? obj.message
              : typeof obj.error?.message === 'string'
                ? obj.error.message
                : 'codex error';
          emitError(msg);
          break;
        }
        default:
          break;
      }
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (!running) return;
      for (const line of splitter.flush()) handleLine(line);
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });

      const crashed =
        !cancelled &&
        !killed &&
        !spawnError &&
        (signal !== null || (code !== null && code !== 0 && !sawError));
      let syntheticError = false;
      if (!cancelled && !killed && !sawError) {
        if (spawnError) {
          const errCode = (spawnError as NodeJS.ErrnoException).code;
          const msg =
            errCode === 'ENOENT'
              ? `Codex CLI not found (${binary}). Install it or set TILLR_CODEX_BIN.`
              : `Failed to start codex: ${spawnError.message}`;
          emitError(msg);
        } else if (code !== 0 && !signal) {
          syntheticError = true;
          emitError(formatErrorMessage(stderr, code));
        }
      }
      if (crashed) {
        running = false;
        child = null;
        pending.length = 0;
        notifyExit(code, signal, syntheticError);
        return;
      }
      const totalIn = tokens.input + tokens.cached;
      emit({
        type: 'turn_complete',
        conversationId: sessionId,
        ...(totalIn + tokens.output > 0
          ? { usage: `${compact(totalIn)} in | ${compact(tokens.output)} out` }
          : {}),
      });
      running = false;
      child = null;
      if (killed) {
        notifyExit(code, signal);
      } else if (pending.length > 0) {
        const next = pending.shift()!;
        runTurn(next.text, next.images);
      }
    };

    try {
      let imagePaths: string[] = [];
      if (images && images.length > 0) {
        const saved = saveImagesToTmp(images);
        tmpDir = saved.dir;
        imagePaths = saved.paths;
      }
      const args = buildArgs({ ...opts, conversationId: sessionId }, imagePaths);
      args.push('-');
      const managedEnv =
        !opts.safeMode && opts.managedMcp ? toCodexMcpConfig(opts.managedMcp).env : undefined;
      const env: Record<string, string | undefined> = {
        ...getEnv(),
        ...(managedEnv ?? {}),
        ...(opts.tillrMcp ? { TILLR_MCP_TOKEN: opts.tillrMcp.token } : {}),
      };
      child = spawnCommand(binary, args, {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      return finish(null, null, err as Error);
    }

    const proc = child;
    proc.stdin?.on('error', () => {
      // Avoid unhandled EPIPE when child exits before stdin finishes writing.
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) handleLine(line);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    proc.on('error', (err) => finish(null, null, err));
    proc.on('close', (code, signal) => finish(code, signal));
    proc.stdin?.write(text);
    proc.stdin?.end();
  };

  return {
    sendUserMessage(text, images) {
      if (killed) return;
      if (running) pending.push({ text, images });
      else runTurn(text, images);
    },
    cancel() {
      cancelled = true;
      pending.length = 0;
      try {
        killChild(child, 'SIGINT');
      } catch {
        // Already exited.
      }
    },
    kill() {
      if (killed) return;
      killed = true;
      pending.length = 0;
      if (child) {
        try {
          killChild(child, 'SIGTERM');
        } catch {
          // Already exited.
        }
      } else if (!running) {
        setImmediate(() => notifyExit(null, 'SIGTERM'));
      }
    },
    onEvent(cb) {
      eventListeners.add(cb);
    },
    onExit(cb) {
      exitListeners.add(cb);
    },
  };
}
