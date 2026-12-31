import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentType, ImageAttachment, QuestionOption, StreamEventPayload } from '@tillr/shared';
import { NdjsonLineSplitter } from './ndjsonLineSplitter.js';
import type { AgentProcess } from './types.js';
import { AgySubagentTracker } from './agySubagentTracker.js';
import { SubagentTracker } from './subagentTracker.js';
import { parseStopHookUsage, readAgyUsage, recordClaudeLimits } from '../usageLine.js';
import { uploadsDir } from '../platformDirs.js';
import { resolveSpawnTarget, spawnCommand } from '../platform/spawnCommand.js';
import { killChild } from '../platform/shell.js';

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        typeof item === 'object' && item && 'text' in item
          ? String((item as { text: unknown }).text)
          : JSON.stringify(item),
      )
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function extractQuestionOptions(name: string, input: unknown): QuestionOption[] | null {
  if (!input || typeof input !== 'object') return null;
  // Claude's AskUserQuestion is bridged to question cards and already answered by the time the
  // turn ends; its options must never resurface as quick replies.
  if (name === 'AskUserQuestion') return null;
  const lower = name.toLowerCase();
  if (!lower.includes('question')) return null;

  const obj = input as Record<string, unknown>;
  const questions = Array.isArray(obj.questions) ? obj.questions : [obj];
  const options: QuestionOption[] = [];
  for (const q of questions as Record<string, unknown>[]) {
    if (Array.isArray(q.options)) {
      for (const opt of q.options) {
        if (typeof opt === 'string') {
          options.push({ label: opt, value: opt });
        } else if (opt && typeof opt === 'object' && 'label' in opt) {
          const label = String((opt as { label: unknown }).label);
          options.push({ label, value: label });
        }
      }
    }
  }
  return options.length > 0 ? options : null;
}

/**
 * Claude queues a new turn right after a background agent ends. Wait this long for it to start
 * before treating the session as finished.
 */
const AGENT_WAKE_GRACE_MS = 3000;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Prompt-side tokens of one Claude API call (fresh + cache read + cache creation input). */
export function claudeContextTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const total =
    num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
  return total > 0 ? total : undefined;
}

/** Largest `contextWindow` among the models listed in a `result` event's `modelUsage`. */
export function claudeContextWindow(modelUsage: unknown): number | undefined {
  if (!modelUsage || typeof modelUsage !== 'object') return undefined;
  let max = 0;
  for (const entry of Object.values(modelUsage as Record<string, unknown>)) {
    if (entry && typeof entry === 'object') {
      max = Math.max(max, num((entry as Record<string, unknown>).contextWindow));
    }
  }
  return max > 0 ? max : undefined;
}

const AGY_CLI_SLASH_CMD = /^\/(usage|models|agents|help|changelog)(\s.*)?$/i;

export function spawnStreamJsonProcess(
  binary: string,
  args: string[],
  cwd: string,
  protocol: AgentType = 'claude',
  getEnv: () => Record<string, string | undefined> = () => ({ ...process.env, FORCE_COLOR: '0' }),
): AgentProcess {
  const child = spawnCommand(binary, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: getEnv(),
  });

  const eventListeners = new Set<(ev: StreamEventPayload) => void>();
  const exitListeners = new Set<
    (code: number | null, signal: NodeJS.Signals | null, syntheticError?: boolean) => void
  >();
  const splitter = new NdjsonLineSplitter();
  let sawTextDelta = false;
  let sawThinkingDelta = false;
  let emittedTextInTurn = false;
  let textBlockBoundary = false;
  let lastTextTrailingNewlines = 0;
  let emittedThinkingInTurn = false;
  let thinkingBlockBoundary = false;
  let sawError = false;
  let closed = false;
  let stderrBuf = '';
  let lastUserText = '';
  let lastAgyTextStepIndex: number | null = null;
  let turnStartMs = 0;
  let turnUsage: string | undefined;
  /** Prompt-side tokens of the last main-thread model call of the running turn. */
  let turnContextTokens: number | undefined;
  let pendingTurnEnd: Promise<void> | null = null;

  // Claude ends its turn (`result`) while background agents are still working, then starts another
  // one when they report. The held turn_complete is sent only once no agent work is left.
  let agentReportPending = false;
  let heldTurnComplete: StreamEventPayload | null = null;
  let wakeTimer: NodeJS.Timeout | null = null;

  const subagents = new SubagentTracker((list) =>
    emit({ type: 'subagents_updated', subagents: list }),
  );
  const agyHome = getEnv().HOME ?? process.env.HOME ?? os.homedir();
  const agySubagents = protocol === 'agy'
    ? new AgySubagentTracker(
        (list) => emit({ type: 'subagents_updated', subagents: list }),
        {
          brainDir: path.join(agyHome, '.gemini', 'antigravity-cli', 'brain'),
          summariesDbPath: path.join(agyHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
        },
      )
    : null;

  const emittedAgyTools = new Set<string>();
  // True while legacy quick-reply options are on screen; a later non-question tool call retires them.
  let questionOptionsLive = false;
  const syncQuestionOptions = (name: string, input: unknown) => {
    const opts = extractQuestionOptions(name, input);
    if (opts) {
      questionOptionsLive = true;
      emit({ type: 'question_options', options: opts });
    } else if (questionOptionsLive && !name.toLowerCase().includes('question')) {
      questionOptionsLive = false;
      emit({ type: 'question_options', options: [] });
    }
  };

  const emit = (ev: StreamEventPayload) => {
    if (ev.type === 'error') sawError = true;
    for (const cb of eventListeners) cb(ev);
  };

  const resetTurnTextState = () => {
    sawTextDelta = false;
    sawThinkingDelta = false;
    emittedTextInTurn = false;
    textBlockBoundary = false;
    lastTextTrailingNewlines = 0;
    emittedThinkingInTurn = false;
    thinkingBlockBoundary = false;
  };

  const clearWakeTimer = () => {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
  };

  const discardHeldTurn = () => {
    clearWakeTimer();
    heldTurnComplete = null;
  };

  const releaseHeldTurn = () => {
    const ev = heldTurnComplete;
    discardHeldTurn();
    agentReportPending = false;
    if (!ev) return;
    resetTurnTextState();
    emit(ev);
  };

  /** Releases the held turn_complete if no agent is running and Claude does not resume shortly. */
  const scheduleHeldTurnRelease = () => {
    clearWakeTimer();
    if (heldTurnComplete && !subagents.hasRunningAgents()) {
      wakeTimer = setTimeout(releaseHeldTurn, AGENT_WAKE_GRACE_MS);
    }
  };

  const onClaudeTurnStart = () => {
    discardHeldTurn();
    agentReportPending = false;
  };

  const emitClaudeText = (text: string) => {
    if (!text) return;
    if (textBlockBoundary && emittedTextInTurn && !text.startsWith('\n')) {
      const sep = lastTextTrailingNewlines >= 2 ? '' : lastTextTrailingNewlines === 1 ? '\n' : '\n\n';
      if (sep) emit({ type: 'text_delta', text: sep });
    }
    textBlockBoundary = false;
    emittedTextInTurn = true;
    if (text.endsWith('\n\n')) {
      lastTextTrailingNewlines = 2;
    } else if (text === '\n') {
      lastTextTrailingNewlines = Math.min(2, lastTextTrailingNewlines + 1);
    } else if (text.endsWith('\n')) {
      lastTextTrailingNewlines = 1;
    } else {
      lastTextTrailingNewlines = 0;
    }
    emit({ type: 'text_delta', text });
  };

  const emitClaudeThinking = (text: string) => {
    if (!text) return;
    if (thinkingBlockBoundary && emittedThinkingInTurn && !text.startsWith('\n')) {
      emit({ type: 'thinking_delta', text: '\n\n' });
    }
    thinkingBlockBoundary = false;
    emittedThinkingInTurn = true;
    emit({ type: 'thinking_delta', text });
  };

  const runAgyOneShotSlash = (cmdText: string) => {
    const target = resolveSpawnTarget(binary, ['--print', cmdText], { env: getEnv(), cwd });
    execFile(
      target.command,
      target.args,
      { cwd, timeout: 15000, env: getEnv(), windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments },
      (err, stdout, stderr) => {
        if (err) {
          emit({
            type: 'error',
            message: stderr?.trim() || err.message || `Command ${cmdText} failed`,
          });
        } else {
          const out = stdout.trim();
          emit({
            type: 'text_delta',
            text: out ? `\`\`\`text\n${out}\n\`\`\`` : '(no output)',
          });
        }
        emit({ type: 'turn_complete', conversationId: undefined, costUsd: undefined });
      },
    );
  };

  const handleAgyEvent = (obj: Record<string, unknown>): boolean => {
    const evType = obj.event;
    if (typeof evType !== 'string') return false;

    if (evType === 'init') {
      const init = (obj.init ?? {}) as Record<string, unknown>;
      const cid = String(obj.conversation_id ?? init.conversation_id ?? init.session_id ?? '');
      if (cid) {
        agySubagents?.setSessionId(cid);
        emit({ type: 'session_started', sessionId: cid, conversationId: cid });
      }
      return true;
    }

    if (evType === 'step_update') {
      const upd = (obj.step_update ?? obj) as Record<string, unknown>;
      if (typeof upd.text_delta === 'string' && upd.text_delta) {
        const stepIdx = typeof upd.step_index === 'number' ? upd.step_index : null;
        if (stepIdx !== null && lastAgyTextStepIndex !== null && stepIdx !== lastAgyTextStepIndex) {
          emit({ type: 'text_delta', text: '\n\n' });
        }
        if (stepIdx !== null) lastAgyTextStepIndex = stepIdx;
        sawTextDelta = true;
        emit({ type: 'text_delta', text: upd.text_delta });
      }
      if (typeof upd.thinking_delta === 'string' && upd.thinking_delta) {
        sawThinkingDelta = true;
        emit({ type: 'thinking_delta', text: upd.thinking_delta });
      }
      if (upd.tool_info && typeof upd.tool_info === 'object') {
        const ti = upd.tool_info as Record<string, unknown>;
        const stepKey =
          upd.step_index !== undefined
            ? `agy-step-${String(upd.step_index)}`
            : String(ti.id ?? ti.tool_call_id ?? `agy-tool-${Date.now()}`);
        const name = String(ti.name ?? upd.tool_name ?? 'tool');
        const input = ti.parameters ?? ti.args ?? ti.arguments ?? ti.input ?? {};
        const state = typeof upd.state === 'string' ? upd.state.toUpperCase() : '';
        const hasOutput = ti.output !== undefined || ti.result !== undefined;

        if (!emittedAgyTools.has(stepKey)) {
          emittedAgyTools.add(stepKey);
          emit({ type: 'tool_use', id: stepKey, name, input });
          agySubagents?.onToolUse(stepKey, name, input);
          syncQuestionOptions(name, input);
        }

        if (hasOutput || state === 'DONE' || state === 'ERROR' || state === 'CANCELLED') {
          const output = stringifyContent(ti.output ?? ti.result ?? '');
          const isError = Boolean(ti.is_error ?? ti.error) || state === 'ERROR';
          emit({
            type: 'tool_result',
            id: stepKey,
            output,
            isError,
          });
          agySubagents?.onToolResult(stepKey, output, isError || state === 'CANCELLED');
        }
      }
      return true;
    }

    if (evType === 'result') {
      const res = (obj.result ?? obj) as Record<string, unknown>;
      const cid =
        typeof res.conversation_id === 'string'
          ? res.conversation_id
          : typeof res.session_id === 'string'
            ? res.session_id
            : undefined;
      const statusStr = typeof res.status === 'string' ? res.status.toUpperCase() : '';
      const errMsg = typeof res.error === 'string' ? res.error : '';
      const isBenignInterrupt =
        statusStr === 'INTERRUPTED' || errMsg.toLowerCase() === 'interrupted';

      if (
        errMsg.includes('is answered by the CLI itself') &&
        lastUserText.trim().startsWith('/')
      ) {
        sawTextDelta = false;
        sawThinkingDelta = false;
        runAgyOneShotSlash(lastUserText.trim());
        return true;
      }

      if ((statusStr === 'ERROR' || errMsg) && !isBenignInterrupt) {
        emit({
          type: 'error',
          message: errMsg || 'Agent turn failed',
        });
      } else if (!sawTextDelta && typeof res.response === 'string' && res.response) {
        emit({ type: 'text_delta', text: res.response });
      }
      sawTextDelta = false;
      sawThinkingDelta = false;
      lastAgyTextStepIndex = null;
      const completeTurn = (usage?: string) => {
        agySubagents?.onTurnComplete();
        emit({
          type: 'turn_complete',
          conversationId: cid,
          costUsd: undefined,
          ...(usage ? { usage } : {}),
        });
      };
      if (cid) {
        pendingTurnEnd = readAgyUsage(cid, turnStartMs).then((usage) => {
          pendingTurnEnd = null;
          completeTurn(usage);
        });
      } else {
        completeTurn();
      }
      return true;
    }

    return false;
  };

  const handleParsed = (obj: Record<string, unknown>) => {
    if (handleAgyEvent(obj)) return;

    const type = obj.type;

    if (type === 'rate_limit_event') {
      void recordClaudeLimits(obj.rate_limit_info);
      return;
    }

    if (type === 'system' && obj.subtype === 'informational') {
      turnUsage = parseStopHookUsage(obj.content) ?? turnUsage;
      return;
    }

    if (type === 'system') {
      const prevAgents = subagents.runningSubagentCount;
      if (subagents.handle(obj)) {
        if (
          subagents.runningSubagentCount < prevAgents &&
          (subagents.isBackgroundTask(obj.task_id) || heldTurnComplete !== null)
        ) {
          agentReportPending = true;
          scheduleHeldTurnRelease();
        }
        return;
      }
    }

    if (type === 'system' && obj.subtype === 'background_tasks_changed') {
      // Background shells are ignored: a dev server may never end.
      const prevAgents = subagents.runningSubagentCount;
      subagents.sync(obj.tasks);
      if (subagents.runningSubagentCount < prevAgents) agentReportPending = true;
      scheduleHeldTurnRelease();
      return;
    }

    if (type === 'system' && obj.subtype === 'init') onClaudeTurnStart();

    if (type === 'system' && (obj.subtype === 'init' || typeof obj.session_id === 'string')) {
      const sid = String(obj.session_id ?? obj.conversation_id ?? '');
      if (sid) {
        emit({ type: 'session_started', sessionId: sid, conversationId: sid });
      }
      return;
    }

    // Subagent messages carry parent_tool_use_id. Only their tool calls are shown: their text is
    // addressed to the main agent, and must not touch the text state of the main thread.
    const parentToolUseId =
      typeof obj.parent_tool_use_id === 'string' && obj.parent_tool_use_id.trim()
        ? obj.parent_tool_use_id
        : undefined;
    const fromSubagent = Boolean(parentToolUseId);

    if (type === 'stream_event' && fromSubagent) return;

    if (type === 'stream_event' && obj.event && typeof obj.event === 'object') {
      const inner = obj.event as Record<string, unknown>;
      if (inner.type === 'message_start') {
        sawTextDelta = false;
        sawThinkingDelta = false;
        if (emittedTextInTurn) textBlockBoundary = true;
        if (emittedThinkingInTurn) thinkingBlockBoundary = true;
        // Claude can start a turn on its own (e.g. when a background task ends).
        discardHeldTurn();
        emit({ type: 'status_change', status: 'running' });
        return;
      }
      if (inner.type === 'content_block_start' && inner.content_block && typeof inner.content_block === 'object') {
        const blockType = (inner.content_block as Record<string, unknown>).type;
        if (blockType === 'text' && emittedTextInTurn) textBlockBoundary = true;
        if (blockType === 'thinking' && emittedThinkingInTurn) thinkingBlockBoundary = true;
        return;
      }
      if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
        const delta = inner.delta as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          sawTextDelta = true;
          emitClaudeText(delta.text);
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          sawThinkingDelta = true;
          emitClaudeThinking(delta.thinking);
        }
      }
      return;
    }

    if (type === 'text_delta' && typeof obj.text === 'string') {
      sawTextDelta = true;
      emitClaudeText(obj.text);
      return;
    }

    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      const content = msg.content;
      if (!fromSubagent) turnContextTokens = claudeContextTokens(msg.usage) ?? turnContextTokens;
      if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (fromSubagent && block.type !== 'tool_use') continue;
          if (block.type === 'text' && typeof block.text === 'string' && !sawTextDelta) {
            emitClaudeText(block.text);
            textBlockBoundary = true;
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && !sawThinkingDelta) {
            emitClaudeThinking(block.thinking);
            thinkingBlockBoundary = true;
          } else if (block.type === 'tool_use') {
            if (!fromSubagent && emittedTextInTurn) textBlockBoundary = true;
            if (!fromSubagent && emittedThinkingInTurn) thinkingBlockBoundary = true;
            const name = String(block.name ?? 'tool');
            const id = String(block.id ?? `tool-${Date.now()}`);
            const input = block.input ?? {};
            emit({
              type: 'tool_use',
              id,
              name,
              input,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
            if (parentToolUseId) {
              subagents.recordChildToolUse(parentToolUseId, { id, name, input });
            } else {
              syncQuestionOptions(name, block.input);
            }
          }
        }
      }
      if (fromSubagent) return;
      sawTextDelta = false;
      sawThinkingDelta = false;
      if (emittedTextInTurn) textBlockBoundary = true;
      if (emittedThinkingInTurn) thinkingBlockBoundary = true;
      return;
    }

    if (type === 'user' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content as Record<string, unknown>[]) {
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const isError = Boolean(block.is_error);
            const output = stringifyContent(block.content);
            subagents.recordOutputFile(block.tool_use_id, output);
            emit({
              type: 'tool_result',
              id: block.tool_use_id,
              output,
              isError,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
            if (parentToolUseId) {
              subagents.recordChildToolResult(parentToolUseId, block.tool_use_id, isError);
            }
          }
        }
      }
      return;
    }

    if (type === 'result') {
      const convId =
        typeof obj.session_id === 'string'
          ? obj.session_id
          : typeof obj.conversation_id === 'string'
            ? obj.conversation_id
            : undefined;
      if (obj.is_error) {
        emit({
          type: 'error',
          message: typeof obj.result === 'string' ? obj.result : 'Agent turn failed',
        });
      }
      const contextWindow = claudeContextWindow(obj.modelUsage);
      heldTurnComplete = {
        type: 'turn_complete',
        conversationId: convId,
        costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(turnContextTokens ? { contextTokens: turnContextTokens } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      };
      turnUsage = undefined;
      turnContextTokens = undefined;
      if (subagents.hasRunningAgents() || agentReportPending) {
        sawTextDelta = false;
        sawThinkingDelta = false;
        scheduleHeldTurnRelease();
      } else {
        releaseHeldTurn();
      }
    }
  };

  const processLines = (lines: string[]) => {
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') {
          handleParsed(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON noise lines printed to stdout.
      }
    }
  };

  child.stdin.on('error', () => {
    // Prevent unhandled EPIPE / ERR_STREAM_DESTROYED crashes.
  });

  child.stdout.on('data', (chunk: Buffer) => {
    processLines(splitter.push(chunk));
  });

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 2048) {
      stderrBuf = stderrBuf.slice(-2048);
    }
  });

  child.on('error', (err) => {
    emit({ type: 'error', message: `Failed to start ${binary}: ${err.message}` });
  });

  child.on('close', (code, signal) => {
    closed = true;
    processLines(splitter.flush());
    subagents.clear();
    agySubagents?.clear();
    releaseHeldTurn();
    let syntheticError = false;
    if (code && code !== 0 && !sawError) {
      const msg = stderrBuf.trim() || `${binary} exited with code ${code}`;
      syntheticError = true;
      emit({ type: 'error', message: msg });
    }
    const notifyExit = () => {
      for (const cb of exitListeners) cb(code, signal, syntheticError);
    };
    // Keep turn_complete before the exit notification.
    if (pendingTurnEnd) void pendingTurnEnd.then(notifyExit);
    else notifyExit();
  });

  const pruneOldUploads = (dir: string, maxAgeMs = 24 * 60 * 60 * 1000) => {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(dir)) {
        const filePath = path.join(dir, name);
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
            fs.unlinkSync(filePath);
          }
        } catch {
          // Ignore individual file errors during best-effort cleanup.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  };

  const saveImagesToTmp = (images: ImageAttachment[]): string[] => {
    const dir = uploadsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneOldUploads(dir);
    return images.map((img, idx) => {
      const ext = img.mimeType.includes('png')
        ? '.png'
        : img.mimeType.includes('webp')
          ? '.webp'
          : '.jpg';
      const safeBase = img.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || `image_${idx}`;
      const filename = `${Date.now()}-${idx}-${safeBase}${safeBase.endsWith(ext) ? '' : ext}`;
      const fullPath = path.join(dir, filename);
      fs.writeFileSync(fullPath, Buffer.from(img.dataBase64, 'base64'), { mode: 0o600 });
      return fullPath;
    });
  };

  return {
    sendUserMessage(text: string, images?: ImageAttachment[]) {
      if (closed || child.stdin.destroyed || child.stdin.writableEnded) return;
      lastUserText = text;
      turnStartMs = Date.now();
      turnUsage = undefined;
      turnContextTokens = undefined;
      onClaudeTurnStart();
      subagents.startTurn();
      agySubagents?.startTurn();
      resetTurnTextState();
      if (protocol === 'agy' && (!images || images.length === 0) && AGY_CLI_SLASH_CMD.test(text.trim())) {
        runAgyOneShotSlash(text.trim());
        return;
      }

      let payload: string;
      if (protocol === 'agy') {
        let content = text;
        if (images && images.length > 0) {
          const paths = saveImagesToTmp(images);
          const refs = paths
            .map((p) => `[Attached image: ${p} — inspect this image file with read_file]`)
            .join('\n');
          content = content ? `${content}\n\n${refs}` : refs;
        }
        payload = JSON.stringify({ event: 'user', message: { content } });
      } else if (images && images.length > 0) {
        const blocks: Record<string, unknown>[] = images.map((img) => ({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.mimeType || 'image/jpeg',
            data: img.dataBase64,
          },
        }));
        if (text.trim()) {
          blocks.push({ type: 'text', text });
        }
        payload = JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } });
      } else {
        payload = JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
      }
      child.stdin.write(payload + '\n');
    },
    cancel() {
      if (!closed) {
        try {
          killChild(child, 'SIGINT');
        } catch {
          // Process already exited.
        }
      }
    },
    kill() {
      subagents.clear();
      agySubagents?.clear();
      if (!closed) {
        try {
          killChild(child, 'SIGTERM');
        } catch {
          // Process already exited.
        }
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
