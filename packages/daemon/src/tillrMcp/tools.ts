import crypto from 'node:crypto';
import { z } from 'zod';
import type { BrowserAction, BrowserPage, StreamEventPayload } from '@tillr/shared';
import type { ToolSpec } from '../native/modelProvider.js';
import type { McpResolution } from './requestRegistry.js';
import { askQuestionBatch, parseQuestionBatch } from './questions.js';
import { BROWSER_TOOLS } from './browserTools.js';

/** Result of a helm tool call, independent of the transport (MCP or in-process). */
export interface TillrToolResult {
  text: string;
  isError: boolean;
}

const PREVIEW_MAX_CHARS = 300;

/** Short human-readable preview of a tool input for approval prompts; undefined when none applies. */
export function approvalPreview(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  let raw: unknown;
  switch (toolName) {
    case 'Bash':
      raw = rec.command;
      break;
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'Read':
      raw = rec.file_path ?? rec.notebook_path;
      break;
    case 'WebFetch':
      raw = rec.url;
      break;
    case 'WebSearch':
      raw = rec.query;
      break;
    default:
      return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  // Spread by code points so a surrogate pair is never cut in half.
  const chars = [...text];
  return chars.length > PREVIEW_MAX_CHARS ? `${chars.slice(0, PREVIEW_MAX_CHARS).join('')}…` : text;
}

/** Host capabilities the tools need for one session. */
export interface TillrToolDeps {
  sessionId: string;
  /** Present only for sessions with browser tools. */
  browser?(action: BrowserAction, signal: AbortSignal): Promise<BrowserPage>;
  interactiveApprovals: boolean;
  evaluate(toolName: string, input: unknown): {
    effect: 'allow' | 'ask' | 'deny';
    reason: string;
    sessionGrantKey?: string;
  };
  addGrant(key: string): void;
  emitPermissionDecision(tool: string, effect: 'ask' | 'deny', reason: string, source: 'policy' | 'user' | 'fallback'): void;
  ask(
    kind: 'approval' | 'question',
    event: StreamEventPayload & { requestId: string },
    signal: AbortSignal,
  ): Promise<McpResolution>;
  checkpoint?: (label?: string) => Promise<{ ref: string; seq: number }>;
  delegate?: (agent: DelegateAgent, task: string, signal: AbortSignal) => Promise<DelegateResult>;
  handoff?: (sessionId: string, note: string) => Promise<{ status: 'disabled' | 'pending' | 'scheduled' }>;
}

export type DelegateAgent = 'claude' | 'codex' | 'agy';

export interface DelegateResult {
  delegationId: string;
  status: 'done' | 'failed' | 'cancelled';
  summary?: string;
  error?: string;
  branch: string;
  worktreePath: string;
  changedFiles: string[];
}

export interface TillrToolDef {
  name: string;
  description: string;
  /** Zod raw shape; used for MCP registration, validation and JSON Schema generation. */
  shape: z.ZodRawShape;
  /**
   * Only meaningful for Claude's permission-prompt hook. The native loop has no external
   * permission prompt to answer, so `approve` is excluded from its toolbox.
   */
  native: boolean;
  /** Registered only for sessions with browser tools. */
  browser?: boolean;
  run(deps: TillrToolDeps, args: Record<string, unknown>, signal: AbortSignal): Promise<TillrToolResult>;
}

const ok = (text: string): TillrToolResult => ({ text, isError: false });
const fail = (text: string): TillrToolResult => ({ text, isError: true });

const askUserOptionSchema = z.union([
  z.string(),
  z.object({
    label: z.string(),
    description: z.string().optional(),
  }),
]);

const askUserQuestionItemSchema = z.object({
  question: z.string(),
  header: z.string().optional(),
  options: z.array(askUserOptionSchema).optional(),
  multiSelect: z.boolean().optional(),
  is_multi_select: z.boolean().optional(),
});

export const TILLR_TOOLS: TillrToolDef[] = [
  {
    name: 'approve',
    description: 'Resolve a Claude tool permission decision through tillr policy.',
    native: false,
    shape: {
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()),
      tool_use_id: z.string().optional(),
    },
    async run(deps, args, signal) {
      const tool_name = args.tool_name as string;
      const input = args.input as Record<string, unknown>;
      const decision = deps.evaluate(tool_name, input);
      if (decision.effect === 'allow') {
        return ok(JSON.stringify({ behavior: 'allow', updatedInput: input }));
      }
      if (decision.effect === 'deny') {
        deps.emitPermissionDecision(tool_name, 'deny', decision.reason, 'policy');
        return ok(JSON.stringify({ behavior: 'deny', message: decision.reason }));
      }
      if (!deps.interactiveApprovals) {
        const reason = `tillr policy requires approval for ${tool_name}: ${decision.reason}. Interactive approvals are not available yet.`;
        deps.emitPermissionDecision(tool_name, 'deny', reason, 'fallback');
        return ok(JSON.stringify({ behavior: 'deny', message: reason }));
      }
      const r = await deps.ask(
        'approval',
        {
          type: 'approval_requested',
          requestId: crypto.randomUUID(),
          action: `Approve ${tool_name}`,
          details: decision.reason,
          tool: tool_name,
          sessionGrantable: !!decision.sessionGrantKey,
          preview: approvalPreview(tool_name, input),
        },
        signal,
      );
      if (r.outcome === 'approved') {
        if (r.scope === 'session' && decision.sessionGrantKey) deps.addGrant(decision.sessionGrantKey);
        return ok(JSON.stringify({ behavior: 'allow', updatedInput: input }));
      }
      const reason = r.reason ?? (r.outcome === 'cancelled' ? 'cancelled' : 'Denied by the user');
      deps.emitPermissionDecision(tool_name, 'deny', reason, 'user');
      return ok(JSON.stringify({ behavior: 'deny', message: reason }));
    },
  },
  {
    name: 'request_approval',
    description: 'Ask the user to approve an action before performing it. Blocks until the user decides.',
    native: true,
    shape: { action: z.string(), details: z.string().optional() },
    async run(deps, args, signal) {
      const action = args.action as string;
      const details = args.details as string | undefined;
      const r = await deps.ask(
        'approval',
        {
          type: 'approval_requested',
          requestId: crypto.randomUUID(),
          action,
          sessionGrantable: false,
          ...(details !== undefined ? { details } : {}),
        },
        signal,
      );
      if (r.outcome === 'approved') return ok('approved');
      const reason = r.reason ?? (r.outcome === 'cancelled' ? 'cancelled' : undefined);
      return ok(reason ? `denied: ${reason}` : 'denied');
    },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user one or more clarifying or multiple-choice questions and wait for the answers. Prefer calling this tool instead of writing numbered question lists in plain text. Pass either "question" (with optional "options", "multiSelect", "header") or a "questions" array for a multi-question batch.',
    native: true,
    shape: {
      question: z.string().optional(),
      header: z.string().optional(),
      options: z.array(askUserOptionSchema).optional(),
      multiSelect: z.boolean().optional(),
      questions: z.array(askUserQuestionItemSchema).optional(),
    },
    async run(deps, args, signal) {
      if (args.questions !== undefined) {
        const parsed = parseQuestionBatch(args.questions, 'ask_user');
        if (!parsed.ok) return fail(parsed.error);
        const r = await askQuestionBatch(
          (event, sig) => deps.ask('question', event, sig),
          parsed.questions,
          signal,
        );
        if (r.outcome !== 'answered') return fail(`no answer (${r.outcome})`);
        const answers: Record<string, string> = {};
        for (const entry of r.entries) answers[entry.question] = entry.answer;
        return ok(JSON.stringify({ answers }));
      }
      if (typeof args.question !== 'string' || !args.question.trim()) {
        return fail('ask_user requires either a non-empty "question" string or a non-empty "questions" array');
      }
      const parsed = parseQuestionBatch(
        [
          {
            question: args.question,
            header: args.header,
            options: args.options,
            multiSelect: args.multiSelect,
          },
        ],
        'ask_user',
      );
      if (!parsed.ok) return fail(parsed.error);
      const r = await askQuestionBatch(
        (event, sig) => deps.ask('question', event, sig),
        parsed.questions,
        signal,
      );
      if (r.outcome !== 'answered') return fail(`no answer (${r.outcome})`);
      return ok(r.entries[0]?.answer ?? '');
    },
  },
  {
    name: 'checkpoint',
    description: 'Create a checkpoint of the workspace.',
    native: true,
    shape: { label: z.string().max(200).optional() },
    async run(deps, args) {
      if (!deps.checkpoint) return fail('Checkpointing is unavailable.');
      try {
        const cp = await deps.checkpoint(args.label as string | undefined);
        return ok(`Created checkpoint ${cp.ref} at seq ${cp.seq}.`);
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  },
  {
    name: 'delegate',
    description: 'Delegate a task to another agent.',
    // Not exposed to the native loop yet: delegation from native sessions is out of scope for now.
    native: false,
    shape: { agent: z.enum(['claude', 'codex', 'agy']), task: z.string().min(1) },
    async run(deps, args, signal) {
      if (!deps.delegate) return fail('Delegation is unavailable.');
      try {
        const result = await deps.delegate(args.agent as DelegateAgent, args.task as string, signal);
        return ok(
          JSON.stringify({
            status: result.status,
            ...(result.summary ? { summary: result.summary } : {}),
            ...(result.error ? { error: result.error } : {}),
            branch: result.branch,
            worktreePath: result.worktreePath,
            changedFiles: result.changedFiles,
          }),
        );
      } catch (error) {
        return fail((error as Error).message);
      }
    },
  },
  {
    name: 'handoff',
    description:
      'Hand this task off to a fresh tillr session when the current task is closed or context is getting large. Pass a ≤25-line note (goal, state, decisions, open points, next step, files touched). The user may be asked to confirm.',
    native: true,
    shape: { note: z.string().min(1).max(8000) },
    async run(deps, args) {
      if (!deps.handoff) return fail('Handoff is unavailable.');
      try {
        const r = await deps.handoff(deps.sessionId, args.note as string);
        if (r.status === 'disabled') return ok('Handoff is disabled in tillr settings; continue in this session.');
        return ok('Handoff note recorded; tillr will continue in a fresh session after this turn (the user may be asked to confirm). Finish your turn normally.');
      } catch (error) {
        return fail((error as Error).message);
      }
    },
  },
];

/** Every tillr tool, the browser ones included. */
const allTools = (): TillrToolDef[] => [...TILLR_TOOLS, ...BROWSER_TOOLS];

/** JSON Schema (derived from the zod shape) of the tools exposed to the native loop. */
const nativeSpecsCache = new Map<boolean, ToolSpec[]>();

export function listNativeToolSpecs(browser = false): ToolSpec[] {
  let specs = nativeSpecsCache.get(browser);
  if (!specs) {
    specs = allTools().filter((t) => t.native && (browser || !t.browser)).map((t) => {
      const schema = z.toJSONSchema(z.object(t.shape)) as Record<string, unknown>;
      delete schema.$schema;
      return { name: t.name, description: t.description, parameters: schema };
    });
    nativeSpecsCache.set(browser, specs);
  }
  return specs;
}

/** Validates args against the tool's schema and runs it. Never throws for bad input. */
export async function runTillrTool(
  deps: TillrToolDeps,
  name: string,
  args: unknown,
  signal: AbortSignal,
  opts: { nativeOnly?: boolean } = {},
): Promise<TillrToolResult> {
  const def = allTools().find((t) => t.name === name && (!opts.nativeOnly || t.native) && (!t.browser || deps.browser));
  if (!def) return fail(`Unknown tool: ${name}`);
  const parsed = z.object(def.shape).safeParse(args ?? {});
  if (!parsed.success) return fail(`Invalid arguments for ${name}: ${parsed.error.message}`);
  return def.run(deps, parsed.data as Record<string, unknown>, signal);
}
