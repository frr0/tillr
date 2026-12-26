import type {
  AgentType,
  ClaudePermissionMode,
  CreateScheduleRequest,
  EffortLevel,
  NativeBillingMode,
  ScheduleAction,
  ScheduleMissedPolicy,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { KNOWN_QUOTA_BUCKETS, NATIVE_BILLING_MODES } from '@tillr/shared';
import { isAgentType } from '../agents.js';
import { validateCronExpression } from './cron.js';

export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 365 * 24 * 60 * 60_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 5 * 60_000;
export const MIN_SHELL_TIMEOUT_MS = 1_000;
export const MAX_SHELL_TIMEOUT_MS = 30 * 60_000;
const MAX_NAME_LEN = 120;

const VALID_PERMISSION_MODES = new Set<ClaudePermissionMode>(['auto', 'bypassPermissions', 'plan']);
const VALID_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_QUOTA_BUCKETS = new Set<string>(KNOWN_QUOTA_BUCKETS);
const UNSAFE_MODEL_RE = /[\s\x00-\x1f\x7f]/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function validateTrigger(raw: unknown): ValidationResult<ScheduleTrigger> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'trigger must be an object' };
  }
  const t = raw as Record<string, unknown>;
  switch (t.kind) {
    case 'at': {
      if (typeof t.runAt !== 'string' || !t.runAt.trim()) {
        return { ok: false, error: 'trigger.runAt must be a non-empty ISO timestamp string' };
      }
      const ms = Date.parse(t.runAt);
      if (!Number.isFinite(ms)) {
        return { ok: false, error: `Invalid trigger.runAt timestamp "${t.runAt}"` };
      }
      return { ok: true, value: { kind: 'at', runAt: new Date(ms).toISOString() } };
    }
    case 'interval': {
      if (typeof t.everyMs !== 'number' || !Number.isFinite(t.everyMs)) {
        return { ok: false, error: 'trigger.everyMs must be a finite number' };
      }
      if (t.everyMs < MIN_INTERVAL_MS) {
        return { ok: false, error: `trigger.everyMs must be at least ${MIN_INTERVAL_MS} ms (1 minute)` };
      }
      if (t.everyMs > MAX_INTERVAL_MS) {
        return { ok: false, error: `trigger.everyMs must not exceed ${MAX_INTERVAL_MS} ms` };
      }
      return { ok: true, value: { kind: 'interval', everyMs: Math.round(t.everyMs) } };
    }
    case 'cron': {
      if (typeof t.expression !== 'string' || !t.expression.trim()) {
        return { ok: false, error: 'trigger.expression must be a non-empty cron expression' };
      }
      const timezone =
        t.timezone === undefined
          ? undefined
          : typeof t.timezone === 'string' && t.timezone.trim()
            ? t.timezone.trim()
            : null;
      if (timezone === null) {
        return { ok: false, error: 'trigger.timezone must be a non-empty IANA timezone string' };
      }
      const cronErr = validateCronExpression(t.expression, timezone);
      if (cronErr) {
        return { ok: false, error: cronErr };
      }
      return {
        ok: true,
        value: {
          kind: 'cron',
          expression: t.expression.trim().replace(/\s+/g, ' '),
          ...(timezone ? { timezone } : {}),
        },
      };
    }
    case 'quota_ready': {
      if (typeof t.bucket !== 'string' || !t.bucket.trim()) {
        return { ok: false, error: 'trigger.bucket must be a non-empty string' };
      }
      const bucket = t.bucket.trim();
      if (!VALID_QUOTA_BUCKETS.has(bucket)) {
        return {
          ok: false,
          error: `Invalid trigger.bucket "${bucket}" (expected one of: ${KNOWN_QUOTA_BUCKETS.join(', ')})`,
        };
      }
      if (t.minFiveHourPct !== undefined) {
        if (
          typeof t.minFiveHourPct !== 'number' ||
          !Number.isFinite(t.minFiveHourPct) ||
          t.minFiveHourPct < 0 ||
          t.minFiveHourPct > 100
        ) {
          return { ok: false, error: 'trigger.minFiveHourPct must be a number between 0 and 100' };
        }
      }
      if (t.requireWeeklyAvailable !== undefined && typeof t.requireWeeklyAvailable !== 'boolean') {
        return { ok: false, error: 'trigger.requireWeeklyAvailable must be a boolean' };
      }
      if (t.waitForReset !== undefined && typeof t.waitForReset !== 'boolean') {
        return { ok: false, error: 'trigger.waitForReset must be a boolean' };
      }
      return {
        ok: true,
        value: {
          kind: 'quota_ready',
          bucket,
          ...(t.minFiveHourPct !== undefined ? { minFiveHourPct: t.minFiveHourPct } : {}),
          ...(t.requireWeeklyAvailable !== undefined
            ? { requireWeeklyAvailable: t.requireWeeklyAvailable }
            : {}),
          ...(t.waitForReset !== undefined ? { waitForReset: t.waitForReset } : {}),
        },
      };
    }
    default:
      return { ok: false, error: 'trigger.kind must be one of: at, interval, cron, quota_ready' };
  }
}

export function validateAction(raw: unknown): ValidationResult<ScheduleAction> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'action must be an object' };
  }
  const a = raw as Record<string, unknown>;
  switch (a.kind) {
    case 'new_session': {
      if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
        return { ok: false, error: 'action.cwd must be a non-empty string' };
      }
      if (typeof a.agent !== 'string' || !isAgentType(a.agent)) {
        return { ok: false, error: `Invalid action.agent "${String(a.agent)}"` };
      }
      if (typeof a.prompt !== 'string' || !a.prompt.trim()) {
        return { ok: false, error: 'action.prompt must be a non-empty string' };
      }
      if (a.model !== undefined) {
        if (typeof a.model !== 'string' || !a.model.trim()) {
          return { ok: false, error: 'action.model must be a non-empty string' };
        }
        const trimmedModel = a.model.trim();
        if (trimmedModel.startsWith('-') || UNSAFE_MODEL_RE.test(trimmedModel)) {
          return {
            ok: false,
            error: 'action.model must not start with "-" or contain whitespace or control characters',
          };
        }
      }
      if (
        a.effort !== undefined &&
        (typeof a.effort !== 'string' || !VALID_EFFORTS.has(a.effort as EffortLevel))
      ) {
        return { ok: false, error: `Invalid action.effort "${String(a.effort)}"` };
      }
      if (
        a.permissionMode !== undefined &&
        (typeof a.permissionMode !== 'string' ||
          !VALID_PERMISSION_MODES.has(a.permissionMode as ClaudePermissionMode))
      ) {
        return { ok: false, error: `Invalid action.permissionMode "${String(a.permissionMode)}"` };
      }
      if (a.billingMode !== undefined) {
        if (!(NATIVE_BILLING_MODES as readonly unknown[]).includes(a.billingMode)) {
          return { ok: false, error: `Invalid action.billingMode "${String(a.billingMode)}"` };
        }
        if (a.agent !== 'native') {
          return { ok: false, error: 'action.billingMode is only supported when action.agent is "native"' };
        }
      }
      for (const flag of ['safeMode', 'worktree', 'browserTools', 'disableSkills'] as const) {
        if (a[flag] !== undefined && typeof a[flag] !== 'boolean') {
          return { ok: false, error: `action.${flag} must be a boolean` };
        }
      }
      return {
        ok: true,
        value: {
          kind: 'new_session',
          cwd: a.cwd.trim(),
          agent: a.agent as AgentType,
          prompt: a.prompt,
          ...(typeof a.model === 'string' ? { model: a.model.trim() } : {}),
          ...(a.effort !== undefined ? { effort: a.effort as EffortLevel } : {}),
          ...(a.permissionMode !== undefined
            ? { permissionMode: a.permissionMode as ClaudePermissionMode }
            : {}),
          ...(a.safeMode !== undefined ? { safeMode: a.safeMode as boolean } : {}),
          ...(a.worktree !== undefined ? { worktree: a.worktree as boolean } : {}),
          ...(a.browserTools !== undefined ? { browserTools: a.browserTools as boolean } : {}),
          ...(a.disableSkills !== undefined ? { disableSkills: a.disableSkills as boolean } : {}),
          ...(a.billingMode !== undefined ? { billingMode: a.billingMode as NativeBillingMode } : {}),
        },
      };
    }
    case 'follow_up': {
      if (typeof a.sessionId !== 'string' || !a.sessionId.trim()) {
        return { ok: false, error: 'action.sessionId must be a non-empty string' };
      }
      if (typeof a.prompt !== 'string' || !a.prompt.trim()) {
        return { ok: false, error: 'action.prompt must be a non-empty string' };
      }
      return {
        ok: true,
        value: {
          kind: 'follow_up',
          sessionId: a.sessionId.trim(),
          prompt: a.prompt,
        },
      };
    }
    case 'shell': {
      if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
        return { ok: false, error: 'action.cwd must be a non-empty string' };
      }
      if (typeof a.command !== 'string' || !a.command.trim()) {
        return { ok: false, error: 'action.command must be a non-empty string' };
      }
      if (a.timeoutMs !== undefined) {
        if (
          typeof a.timeoutMs !== 'number' ||
          !Number.isFinite(a.timeoutMs) ||
          a.timeoutMs < MIN_SHELL_TIMEOUT_MS ||
          a.timeoutMs > MAX_SHELL_TIMEOUT_MS
        ) {
          return {
            ok: false,
            error: `action.timeoutMs must be between ${MIN_SHELL_TIMEOUT_MS} and ${MAX_SHELL_TIMEOUT_MS} ms`,
          };
        }
      }
      return {
        ok: true,
        value: {
          kind: 'shell',
          cwd: a.cwd.trim(),
          command: a.command,
          ...(a.timeoutMs !== undefined ? { timeoutMs: Math.round(a.timeoutMs) } : {}),
        },
      };
    }
    default:
      return { ok: false, error: 'action.kind must be one of: new_session, follow_up, shell' };
  }
}

export function validateMissedPolicy(raw: unknown): ValidationResult<ScheduleMissedPolicy> {
  if (raw === 'skip' || raw === 'run_now') return { ok: true, value: raw };
  return { ok: false, error: 'missedPolicy must be "skip" or "run_now"' };
}

export function validateCreateScheduleRequest(raw: unknown): ValidationResult<CreateScheduleRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || !r.name.trim()) {
    return { ok: false, error: 'name must be a non-empty string' };
  }
  if (r.name.trim().length > MAX_NAME_LEN) {
    return { ok: false, error: `name must not exceed ${MAX_NAME_LEN} characters` };
  }
  const trigger = validateTrigger(r.trigger);
  if (!trigger.ok) return trigger;
  const action = validateAction(r.action);
  if (!action.ok) return action;
  let missedPolicy: ScheduleMissedPolicy = 'skip';
  if (r.missedPolicy !== undefined) {
    const mp = validateMissedPolicy(r.missedPolicy);
    if (!mp.ok) return mp;
    missedPolicy = mp.value;
  }
  return {
    ok: true,
    value: {
      name: r.name.trim(),
      trigger: trigger.value,
      action: action.value,
      missedPolicy,
    },
  };
}

export function validateUpdateScheduleRequest(raw: unknown): ValidationResult<UpdateScheduleRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const r = raw as Record<string, unknown>;
  const out: UpdateScheduleRequest = {};
  if (r.name !== undefined) {
    if (typeof r.name !== 'string' || !r.name.trim()) {
      return { ok: false, error: 'name must be a non-empty string' };
    }
    if (r.name.trim().length > MAX_NAME_LEN) {
      return { ok: false, error: `name must not exceed ${MAX_NAME_LEN} characters` };
    }
    out.name = r.name.trim();
  }
  if (r.trigger !== undefined) {
    const trigger = validateTrigger(r.trigger);
    if (!trigger.ok) return trigger;
    out.trigger = trigger.value;
  }
  if (r.action !== undefined) {
    const action = validateAction(r.action);
    if (!action.ok) return action;
    out.action = action.value;
  }
  if (r.missedPolicy !== undefined) {
    const mp = validateMissedPolicy(r.missedPolicy);
    if (!mp.ok) return mp;
    out.missedPolicy = mp.value;
  }
  if (Object.keys(out).length === 0) {
    return { ok: false, error: 'Update request must include at least one field' };
  }
  return { ok: true, value: out };
}
