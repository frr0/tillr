import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImageAttachment, StreamEventPayload } from '@shellgui/shared';
import { NdjsonLineSplitter } from './ndjsonLineSplitter.js';
import { prepareOpencodeSession, wantsRestrictions } from './opencodePermissions.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

/** Free model used for new sessions, so opencode never falls back to a billed provider. */
export const OPENCODE_FALLBACK_MODEL = 'opencode/deepseek-v4.1-flash-free';

/** The binary is not on the daemon's PATH: env override, then the default install dir, then PATH. */
export function resolveOpencodeBinary(): string {
  const fromEnv = process.env.SHELLGUI_OPENCODE_BIN?.trim();
  if (fromEnv) return fromEnv;
  const installed = path.join(os.homedir(), '.opencode', 'bin', 'opencode');
  return fs.existsSync(installed) ? installed : 'opencode';
}

type Json = Record<string, any>;

function isConfigObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function envWithHelmMcp(
  env: Record<string, string | undefined>,
  helmMcp: SpawnOptions['helmMcp'],
): Record<string, string | undefined> {
  if (!helmMcp) return env;

  let config: Json = {};
  const content = env.OPENCODE_CONFIG_CONTENT;
  if (content !== undefined) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!isConfigObject(parsed)) throw new Error('expected a JSON object');
      config = parsed;
    } catch (err) {
      console.warn('[opencode] could not merge helm MCP config:', (err as Error).message);
      return env;
    }
  }

  const mcp = config.mcp === undefined ? {} : config.mcp;
  const helm = isConfigObject(mcp) ? (mcp.helm === undefined ? {} : mcp.helm) : undefined;
  if (!isConfigObject(mcp) || !isConfigObject(helm)) {
    console.warn('[opencode] could not merge helm MCP config: expected mcp and mcp.helm objects');
    return env;
  }

  const headers = helm.headers === undefined ? {} : helm.headers;
  if (!isConfigObject(headers)) {
    console.warn('[opencode] could not merge helm MCP config: expected mcp.helm.headers object');
    return env;
  }

  return {
    ...env,
    HELM_MCP_TOKEN: helmMcp.token,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      mcp: {
        ...mcp,
        helm: {
          ...helm,
          type: 'remote',
          url: helmMcp.url,
          oauth: false,
          headers: {
            ...headers,
            Authorization: 'Bearer {env:HELM_MCP_TOKEN}',
          },
        },
      },
    }),
  };
}

function saveImagesToTmp(images: ImageAttachment[]): { dir: string; paths: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellgui-opencode-'));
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
        notifyExit(code, signal, syntheticError);
        return;
      }
      const totalIn = tokens.input + tokens.cache;
      emit({
        type: 'turn_complete',
        conversationId: sessionId,
        ...(cost > 0 ? { costUsd: cost } : {}),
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
      if (!rulesApplied) {
        const restricted = wantsRestrictions(opts);
        const abort = new AbortController();
        setupAbort = abort;
        try {
          const created = await prepareOpencodeSession({
            binary,
            cwd: opts.cwd,
            sessionId,
            disableSkills: opts.disableSkills,
            enabledMcps: opts.enabledMcps,
            signal: abort.signal,
            env: envWithHelmMcp(getEnv(), opts.helmMcp),
          });
          if (created) {
            sessionId = created;
            announcedSession = true;
            emit({ type: 'session_started', sessionId: created, conversationId: created });
          }
          rulesApplied = true;
        } catch (err) {
          if (restricted && !cancelled && !killed) {
            emitError(`Could not apply the skills/MCP options: ${(err as Error).message}`);
            return finish(null, null);
          }
        } finally {
          setupAbort = null;
        }
        if (cancelled || killed) return finish(null, null);
      }
      let model = opts.model;
      if (!model && freshSession) model = await defaultModel().catch(() => OPENCODE_FALLBACK_MODEL);
      if (cancelled || killed) return finish(null, null);
      const args = buildArgs({ ...opts, model, conversationId: sessionId });
      if (images && images.length > 0) {
        const saved = saveImagesToTmp(images);
        tmpDir = saved.dir;
        for (const p of saved.paths) args.push('--file', p);
      }
      // `--` keeps a message starting with '-' from being parsed as a flag.
      args.push('--', text);
      child = spawn(binary, args, {
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: envWithHelmMcp(getEnv(), opts.helmMcp),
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
        child?.kill('SIGINT');
      } catch {
        // Already exited.
      }
    },
    kill() {
      if (killed) return;
      killed = true;
      pending.length = 0;
      setupAbort?.abort();
      if (child) {
        try {
          child.kill('SIGTERM');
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
