import { type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImageAttachment, StreamEventPayload } from '@tillr/shared';
import { tillrEnv } from '../legacy.js';
import { toOpencodeMcpConfig } from '../managedMcp.js';
import { deniableSkillNames } from '../sharedSkills.js';
import { NdjsonLineSplitter } from './ndjsonLineSplitter.js';
import { prepareOpencodeSession, wantsRestrictions } from './opencodePermissions.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';
import { spawnCommand } from '../platform/spawnCommand.js';
import { killChild } from '../platform/shell.js';

/** Free model used for new sessions, so opencode never falls back to a billed provider. */
export const OPENCODE_FALLBACK_MODEL = 'opencode/deepseek-v4.1-flash-free';

/** The binary is not on the daemon's PATH: env override, then the default install dir, then PATH. */
export function resolveOpencodeBinary(): string {
  const fromEnv = tillrEnv('OPENCODE_BIN')?.trim();
  if (fromEnv) return fromEnv;
  const installed = path.join(os.homedir(), '.opencode', 'bin', 'opencode');
  const candidates = process.platform === 'win32' ? [`${installed}.exe`, `${installed}.cmd`, installed] : [installed];
  return candidates.find((c) => fs.existsSync(c)) ?? 'opencode';
}

type Json = Record<string, any>;

const OPENCODE_SERVER_START_TIMEOUT_MS = 20_000;

function withOpencodeMcpConfig(
  baseEnv: Record<string, string | undefined>,
  tillrMcp?: SpawnOptions['tillrMcp'],
  managedMcp?: Record<string, unknown>,
): string {
  let config: Json = {};
  try {
    const parsed: unknown = JSON.parse(baseEnv.OPENCODE_CONFIG_CONTENT ?? '');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Json;
  } catch {
    // Replace invalid user-provided config with the required tillr MCP config.
  }
  const mcp = config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp) ? { ...config.mcp } : {};
  if (managedMcp) {
    for (const [id, entry] of Object.entries(managedMcp)) {
      mcp[id] = entry;
    }
  }
  if (tillrMcp) {
    // A daemon-written entry from before the rename would duplicate the server under its old name.
    if (JSON.stringify(mcp.helm ?? '').includes('HELM_MCP_TOKEN')) delete mcp.helm;
    mcp.tillr = {
      type: 'remote',
      url: tillrMcp.url,
      headers: { Authorization: 'Bearer {env:TILLR_MCP_TOKEN}' },
    };
  }
  config.mcp = mcp;
  return JSON.stringify(config);
}

function clientEnvForServer(
  baseEnv: Record<string, string | undefined>,
  password: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv, OPENCODE_PASSWORD: password };
  delete env.OPENCODE_CONFIG_CONTENT;
  for (const key of Object.keys(env)) {
    if (key.startsWith('TILLR_MCP_') || key.startsWith('HELM_MCP_')) {
      delete env[key];
    }
  }
  return env;
}

function waitForOpencodeServer(proc: ChildProcess, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      proc.stdout?.off('data', onData);
      proc.off('error', onError);
      proc.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error, url?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(url!);
    };
    const onData = (chunk: Buffer) => {
      const lines = `${output}${chunk.toString('utf8')}`.split(/\r?\n/);
      output = (lines.pop() ?? '').slice(-4000);
      for (const line of lines) {
        const match = line.match(/server listening on (https?:\/\/[^\s]+)/);
        if (match) {
          finish(undefined, match[1]);
          break;
        }
      }
    };
    const onError = (error: Error) => finish(error);
    const onClose = (code: number | null, signalName: NodeJS.Signals | null) =>
      finish(new Error(`opencode serve exited before listening (code ${code}, signal ${signalName})`));
    const onAbort = () => finish(new Error('opencode serve startup was aborted'));
    const timeout = setTimeout(
      () => finish(new Error('opencode serve did not start before timeout')),
      OPENCODE_SERVER_START_TIMEOUT_MS,
    );
    proc.stdout?.on('data', onData);
    proc.once('error', onError);
    proc.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function saveImagesToTmp(images: ImageAttachment[]): { dir: string; paths: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-opencode-'));
  const paths = images.map((img, idx) => {
    const ext = img.mimeType.includes('png') ? '.png' : img.mimeType.includes('webp') ? '.webp' : '.jpg';
    const base = img.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || `image_${idx}`;
    const file = path.join(dir, `${idx}-${base}${base.endsWith(ext) ? '' : ext}`);
    fs.writeFileSync(file, Buffer.from(img.dataBase64, 'base64'), { mode: 0o600 });
    return file;
  });
  return { dir, paths };
}

function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  return value == null ? '' : JSON.stringify(value);
}

function compact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n);
}

export class OpencodeAdapter implements AgentAdapter {
  readonly agent = 'opencode' as const;

  /**
   * `defaultModel` picks the model of a new session that has none selected.
   * It must resolve to a free model: opencode's own default may be a billed provider.
   */
  constructor(
    private readonly defaultModel: () => Promise<string> = async () => OPENCODE_FALLBACK_MODEL,
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
  ) {}

  /** Arguments of one turn, without the files and the message. */
  buildArgs(opts: SpawnOptions): string[] {
    const args = ['run', '--format', 'json', '--thinking', '--auto'];
    if (opts.model) args.push('-m', opts.model);
    if (opts.conversationId) args.push('-s', opts.conversationId);
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnOpencodeProcess(
      opts.binary ?? resolveOpencodeBinary(),
      opts,
      (o) => this.buildArgs(o),
      this.defaultModel,
      this.getEnv,
    );
  }
}

/**
 * One opencode process per turn; the object stays alive between turns, remembers the session id
 * and only reports an exit once it is killed.
 */
export function spawnOpencodeProcess(
  binary: string,
  opts: SpawnOptions,
  buildArgs: (opts: SpawnOptions) => string[],
  defaultModel: () => Promise<string>,
  getEnv: () => Record<string, string | undefined> = () => ({ ...process.env, FORCE_COLOR: '0' }),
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
  let rulesApplied = false;
  let setupAbort: AbortController | null = null;
  let serveChild: ChildProcess | null = null;
  let serveUrl: string | null = null;
  let serveStartup: Promise<string | undefined> | null = null;
  // After dedicated startup or lifetime failure, latch shared fallback instead of restarting with stale rules.
  let sharedFallback = false;
  const managedOpencode =
    !opts.safeMode && opts.managedMcp ? toOpencodeMcpConfig(opts.managedMcp) : undefined;
  const hasManagedMcp = Boolean(managedOpencode && Object.keys(managedOpencode.mcp).length > 0);
  const needsDedicatedServer = Boolean(opts.tillrMcp || hasManagedMcp);
  // Safe mode turns skills off too.
  const disableSkills = opts.disableSkills || opts.safeMode;
  const servePassword = needsDedicatedServer ? randomBytes(32).toString('hex') : undefined;

  const stopServe = () => {
    const proc = serveChild;
    if (!proc) return;
    serveChild = null;
    serveUrl = null;
    try {
      killChild(proc, 'SIGTERM');
    } catch {
      // Already exited.
    }
  };

  const ensureDedicatedServer = async (
    baseEnv: Record<string, string | undefined>,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (!needsDedicatedServer || !servePassword || sharedFallback) return undefined;
    if (serveChild && (serveChild.exitCode !== null || serveChild.signalCode !== null)) {
      serveChild = null;
      serveUrl = null;
      sharedFallback = true;
      return undefined;
    }
    if (serveChild && serveUrl) return serveUrl;
    if (serveStartup) return serveStartup;

    const startup = (async (): Promise<string | undefined> => {
      let proc: ChildProcess;
      try {
        const serverEnv: Record<string, string | undefined> = {
          ...baseEnv,
          ...(managedOpencode?.env ?? {}),
          ...(opts.tillrMcp ? { TILLR_MCP_TOKEN: opts.tillrMcp.token } : {}),
          OPENCODE_PASSWORD: servePassword,
          OPENCODE_CONFIG_CONTENT: withOpencodeMcpConfig(baseEnv, opts.tillrMcp, managedOpencode?.mcp),
        };
        proc = spawnCommand(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
          cwd: opts.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: serverEnv,
        });
      } catch (err) {
        if (!signal?.aborted && !killed) {
          sharedFallback = true;
          console.warn('Could not start the dedicated OpenCode MCP server:', err);
        }
        return undefined;
      }
      serveChild = proc;
      const clearServe = () => {
        if (serveChild === proc) {
          serveChild = null;
          serveUrl = null;
          sharedFallback = true;
        }
      };
      proc.on('exit', clearServe);
      proc.on('close', clearServe);
      proc.on('error', clearServe);
      proc.stdout?.on('data', () => {});
      proc.stderr?.on('data', () => {});
      try {
        const url = await waitForOpencodeServer(proc, signal);
        if (signal?.aborted || killed) {
          if (serveChild === proc) stopServe();
          return undefined;
        }
        serveUrl = url;
        return url;
      } catch (err) {
        if (!signal?.aborted && !killed) {
          sharedFallback = true;
          console.warn('Could not start the OpenCode tillr MCP server:', err);
        }
        if (serveChild === proc) stopServe();
        return undefined;
      }
    })();
    serveStartup = startup;
    try {
      return await startup;
    } finally {
      if (serveStartup === startup) serveStartup = null;
    }
  };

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

  const runTurn = async (text: string, images?: ImageAttachment[]) => {
    running = true;
    cancelled = false;
    let sawError = false;
    let emittedText = false;
    let emittedThinking = false;
    let cost = 0;
    let tokens = { input: 0, output: 0, cache: 0 };
    let lastStepIn = 0;
    let stderr = '';
    let tmpDir: string | undefined;
    const splitter = new NdjsonLineSplitter();

    const emitError = (message: string) => {
      sawError = true;
      emit({ type: 'error', message });
    };

    const handleLine = (line: string) => {
      let obj: Json;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (!obj || typeof obj !== 'object') return;
      if (typeof obj.sessionID === 'string' && obj.sessionID) {
        sessionId = obj.sessionID;
        if (!announcedSession) {
          announcedSession = true;
          emit({ type: 'session_started', sessionId: obj.sessionID, conversationId: obj.sessionID });
        }
      }
      const part: Json = obj.part ?? {};
      switch (obj.type) {
        case 'text':
          if (typeof part.text === 'string' && part.text) {
            emit({ type: 'text_delta', text: (emittedText ? '\n\n' : '') + part.text });
            emittedText = true;
          }
          break;
        case 'reasoning':
          if (typeof part.text === 'string' && part.text) {
            emit({ type: 'thinking_delta', text: (emittedThinking ? '\n\n' : '') + part.text });
            emittedThinking = true;
          }
          break;
        case 'tool_use': {
          const id = String(part.id ?? part.callID ?? `tool-${Date.now()}`);
          const state: Json = part.state ?? {};
          emit({ type: 'tool_use', id, name: String(part.tool ?? 'tool'), input: state.input ?? {} });
          const isError = state.status === 'error';
          const output = isError ? (state.error ?? state.output) : state.output;
          emit({
            type: 'tool_result',
            id,
            output: stringifyOutput(output),
            ...(isError ? { isError: true } : {}),
          });
          break;
        }
        case 'step_finish': {
          if (typeof part.cost === 'number') cost += part.cost;
          const t: Json = part.tokens ?? {};
          tokens.input += Number(t.input) || 0;
          tokens.output += Number(t.output) || 0;
          tokens.cache += (Number(t.cache?.read) || 0) + (Number(t.cache?.write) || 0);
          // Context size = prompt side of the last model call (a step), not the turn sum.
          lastStepIn =
            (Number(t.input) || 0) + (Number(t.cache?.read) || 0) + (Number(t.cache?.write) || 0);
          break;
        }
        case 'error': {
          const e: Json = obj.error ?? {};
          emitError(String(e.message ?? e.data?.message ?? e.name ?? e.type ?? 'opencode error'));
          break;
        }
        default:
          // step_start, background_wait, retry: nothing to show.
          break;
      }
    };

    // Resolves once per turn, whichever of exit/error fires first.
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
      if (!running) return;
      for (const line of splitter.flush()) handleLine(line);
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      // The child died on its own: a signal, or a non-zero exit the agent did not explain with an
      // error event. The turn did not finish, so it is reported as an exit instead of completing.
      const agentErrored = sawError;
      const crashed =
        !cancelled &&
        !killed &&
        !spawnError &&
        (signal !== null || (code !== null && code !== 0 && !agentErrored));
      let syntheticError = false;
      if (!cancelled && !killed && !sawError) {
        if (spawnError) {
          emitError(`Failed to start opencode: ${spawnError.message}`);
        } else if (code !== 0 && !signal) {
          syntheticError = true;
          emitError(stderr.trim() || `opencode exited with code ${code}`);
        }
      }
      if (crashed) {
        running = false;
        child = null;
        pending.length = 0;
        stopServe();
        notifyExit(code, signal, syntheticError);
        return;
      }
      const totalIn = tokens.input + tokens.cache;
      emit({
        type: 'turn_complete',
        conversationId: sessionId,
        ...(cost > 0 ? { costUsd: cost } : {}),
        ...(lastStepIn > 0 ? { contextTokens: lastStepIn } : {}),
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
        void runTurn(next.text, next.images);
      }
    };

    try {
      // Skills/MCP restrictions live in the session permissions, applied once per spawned process.
      const freshSession = !sessionId;
      const baseEnv = getEnv();
      const abort = new AbortController();
      setupAbort = abort;
      let server: string | undefined;
      let clientEnv = baseEnv;
      try {
        server = await ensureDedicatedServer(baseEnv, abort.signal);
        if (server && servePassword) clientEnv = clientEnvForServer(baseEnv, servePassword);
        if (!rulesApplied) {
          // A chat's own selection is denied by name as picked, own skills included.
          const disabledSkills = [
            ...new Set([
              ...(opts.disabledSkills?.length
                ? deniableSkillNames('opencode', opts.disabledSkills, baseEnv.HOME, opts.cwd)
                : []),
              ...(opts.chatDisabledSkillIds ?? []),
            ]),
          ];
          const restricted = wantsRestrictions({
            ...opts,
            disableSkills,
            disabledSkills: [...(opts.disabledSkills ?? []), ...(opts.chatDisabledSkillIds ?? [])],
          });
          try {
            const created = await prepareOpencodeSession({
              binary,
              cwd: opts.cwd,
              sessionId,
              disableSkills,
              enabledMcps: opts.enabledMcps,
              disabledMcps: opts.disabledMcps,
              disabledSkills: disabledSkills.length > 0 ? disabledSkills : undefined,
              permissionPolicy: opts.permissionPolicy,
              permissionMode: opts.permissionMode,
              signal: abort.signal,
              env: clientEnv,
              server,
              tillrEnabled: Boolean(server && opts.tillrMcp),
              browserTools: Boolean(server && opts.tillrMcp?.browserTools),
            });
            if (created) {
              sessionId = created;
              announcedSession = true;
              emit({ type: 'session_started', sessionId: created, conversationId: created });
            }
            rulesApplied = true;
          } catch (err) {
            if ((restricted || (server !== undefined && opts.tillrMcp)) && !cancelled && !killed) {
              emitError(`Could not apply the skills/MCP/permission options: ${(err as Error).message}`);
              return finish(null, null);
            }
          }
        }
      } finally {
        setupAbort = null;
      }
      if (cancelled || killed) return finish(null, null);
      let model = opts.model;
      // A resumed session keeps its previous model, so a reset one needs the default passed too.
      if (!model && (freshSession || opts.modelReset)) model = await defaultModel().catch(() => OPENCODE_FALLBACK_MODEL);
      if (cancelled || killed) return finish(null, null);
      const args = buildArgs({ ...opts, model, conversationId: sessionId });
      if (server) args.splice(1, 0, '--server', server);
      if (images && images.length > 0) {
        const saved = saveImagesToTmp(images);
        tmpDir = saved.dir;
        for (const p of saved.paths) args.push('--file', p);
      }
      // `--` keeps a message starting with '-' from being parsed as a flag.
      args.push('--', text);
      child = spawnCommand(binary, args, {
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: clientEnv,
      });
    } catch (err) {
      return finish(null, null, err as Error);
    }
    const proc = child;
    proc.stdout!.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) handleLine(line);
    });
    proc.stderr!.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    proc.on('error', (err) => finish(null, null, err));
    proc.on('close', (code, signal) => finish(code, signal));
  };

  return {
    sendUserMessage(text, images) {
      if (killed) return;
      if (running) pending.push({ text, images });
      else void runTurn(text, images);
    },
    cancel() {
      cancelled = true;
      pending.length = 0;
      setupAbort?.abort();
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
      setupAbort?.abort();
      stopServe();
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
