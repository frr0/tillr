import crypto from 'node:crypto';
import type { StreamEventPayload } from '@tillr/shared';
import type { McpResolution } from './requestRegistry.js';

export const TILLR_ANSWERED_PREFIX = 'Answered via tillr';
export const AGY_PRE_TOOL_DENY_PREFIX = 'tool call denied by pre-tool hook: ';
// 6 x 10 min TILLR_MCP_TIMEOUT_MS = 3600s PreToolUse hook timeout.
export const MAX_QUESTION_BATCH = 6;

export interface NormalizedQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: string[];
}

export type ParseQuestionBatchResult =
  | { ok: true; questions: NormalizedQuestion[] }
  | { ok: false; error: string };

export function parseQuestionBatch(rawQuestions: unknown, toolLabel: string): ParseQuestionBatchResult {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { ok: false, error: `${toolLabel} requires a non-empty "questions" array` };
  }
  if (rawQuestions.length > MAX_QUESTION_BATCH) {
    return { ok: false, error: `${toolLabel} supports at most ${MAX_QUESTION_BATCH} questions per call` };
  }
  const questions: NormalizedQuestion[] = [];
  for (const raw of rawQuestions) {
    const q = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    if (typeof q.question !== 'string' || !q.question.trim()) {
      return { ok: false, error: `${toolLabel} has an invalid question entry` };
    }
    const question = q.question.trim();
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    const options = Array.isArray(q.options)
      ? q.options.flatMap((o) => {
          const label = typeof o === 'string' ? o : (o as { label?: unknown } | null)?.label;
          return typeof label === 'string' && label.trim() ? [label.trim()] : [];
        })
      : [];
    questions.push({
      question,
      ...(header !== undefined ? { header } : {}),
      multiSelect: q.multiSelect === true || q.is_multi_select === true,
      options,
    });
  }
  if (new Set(questions.map((q) => q.question)).size !== questions.length) {
    return { ok: false, error: `${toolLabel} questions must have unique text` };
  }
  return { ok: true, questions };
}

export type QuestionEventPayload = Extract<StreamEventPayload, { type: 'user_question' }> & {
  requestId: string;
};

export type AskQuestionFn = (event: QuestionEventPayload, signal: AbortSignal) => Promise<McpResolution>;

export type AskQuestionBatchResult =
  | { outcome: 'answered'; entries: Array<{ question: string; answer: string }> }
  | { outcome: 'aborted' }
  | { outcome: Exclude<McpResolution['outcome'], 'answered'> };

export async function askQuestionBatch(
  askFn: AskQuestionFn,
  questions: NormalizedQuestion[],
  signal: AbortSignal,
): Promise<AskQuestionBatchResult> {
  const entries: Array<{ question: string; answer: string }> = [];
  const total = questions.length;
  for (let i = 0; i < total; i++) {
    if (signal.aborted) return { outcome: 'aborted' };
    const q = questions[i];
    const text = `${q.header ? `${q.header}: ` : ''}${q.question}`;
    const r = await askFn(
      {
        type: 'user_question',
        requestId: crypto.randomUUID(),
        question: text,
        ...(q.options.length > 0 ? { options: q.options } : {}),
        ...(q.multiSelect ? { multiSelect: true } : {}),
        ...(total > 1 ? { questionIndex: i + 1, questionTotal: total } : {}),
      },
      signal,
    );
    if (signal.aborted && r.outcome === 'cancelled') return { outcome: 'aborted' };
    if (r.outcome !== 'answered') {
      return { outcome: r.outcome };
    }
    entries.push({ question: q.question, answer: r.answer ?? '' });
  }
  return { outcome: 'answered', entries };
}

export function formatAgyHookAnswers(entries: Array<{ question: string; answer: string }>): string {
  const header = `${TILLR_ANSWERED_PREFIX} (the user already answered via interactive UI; proceed using these answers without repeating the question):`;
  const lines = entries.map((e) => `- ${e.question}: ${e.answer}`);
  return [header, ...lines].join('\n');
}
