import { spawn } from 'node:child_process';
import type { QuestionOption, StreamEventPayload } from '@shellgui/shared';
import { NdjsonLineSplitter } from './ndjsonLineSplitter.js';
import type { AgentProcess } from './types.js';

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

export function spawnStreamJsonProcess(
  binary: string,
  args: string[],
  cwd: string,
): AgentProcess {
  const child = spawn(binary, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0' },
  });

  const eventListeners = new Set<(ev: StreamEventPayload) => void>();
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  const splitter = new NdjsonLineSplitter();
  let sawDeltaThisTurn = false;

  const emit = (ev: StreamEventPayload) => {
    for (const cb of eventListeners) cb(ev);
  };

  const handleParsed = (obj: Record<string, unknown>) => {
    const type = obj.type;

    if (type === 'system' && (obj.subtype === 'init' || typeof obj.session_id === 'string')) {
      const sid = String(obj.session_id ?? obj.conversation_id ?? '');
      if (sid) {
        emit({ type: 'session_started', sessionId: sid, conversationId: sid });
      }
      return;
    }

    if (type === 'stream_event' && obj.event && typeof obj.event === 'object') {
      const inner = obj.event as Record<string, unknown>;
      if (inner.type === 'content_block_delta' && inner.delta && typeof inner.delta === 'object') {
        const delta = inner.delta as Record<string, unknown>;
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          sawDeltaThisTurn = true;
          emit({ type: 'text_delta', text: delta.text });
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          emit({ type: 'thinking_delta', text: delta.thinking });
        }
      }
      return;
    }

    if (type === 'text_delta' && typeof obj.text === 'string') {
      sawDeltaThisTurn = true;
      emit({ type: 'text_delta', text: obj.text });
      return;
    }

    if (type === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content as Record<string, unknown>[]) {
          if (block.type === 'text' && typeof block.text === 'string' && !sawDeltaThisTurn) {
            emit({ type: 'text_delta', text: block.text });
          } else if (block.type === 'thinking' && typeof block.thinking === 'string' && !sawDeltaThisTurn) {
            emit({ type: 'thinking_delta', text: block.thinking });
          } else if (block.type === 'tool_use') {
            const name = String(block.name ?? 'tool');
            const id = String(block.id ?? `tool-${Date.now()}`);
            emit({ type: 'tool_use', id, name, input: block.input ?? {} });
            const opts = extractQuestionOptions(name, block.input);
            if (opts) {
              emit({ type: 'question_options', options: opts });
            }
          }
        }
      }
      return;
    }

    if (type === 'user' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content as Record<string, unknown>[]) {
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            emit({
              type: 'tool_result',
              id: block.tool_use_id,
              output: stringifyContent(block.content),
              isError: Boolean(block.is_error),
            });
          }
        }
      }
      return;
    }

    if (type === 'result') {
      sawDeltaThisTurn = false;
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
      emit({
        type: 'turn_complete',
        conversationId: convId,
        costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined,
      });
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

  child.stdout.on('data', (chunk: Buffer) => {
    processLines(splitter.push(chunk));
  });

  child.stderr.on('data', () => {
    // Stderr diagnostics do not crash the stream.
  });

  child.on('error', (err) => {
    emit({ type: 'error', message: `Failed to start ${binary}: ${err.message}` });
  });

  child.on('exit', (code, signal) => {
    processLines(splitter.flush());
    for (const cb of exitListeners) cb(code, signal);
  });

  return {
    sendUserMessage(text: string) {
      sawDeltaThisTurn = false;
      const payload = JSON.stringify({
        type: 'user',
        message: { role: 'user', content: text },
      });
      child.stdin.write(payload + '\n');
    },
    cancel() {
      if (!child.killed) {
        child.kill('SIGINT');
      }
    },
    kill() {
      if (!child.killed) {
        child.kill('SIGTERM');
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
