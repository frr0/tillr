import path from 'node:path';
import type { PermissionEffect, PermissionPolicy, PermissionRule } from '@tillr/shared';
import { presetFor } from './presets.js';
import type { NormalizedCall } from './normalize.js';
import { SessionGrants } from './grants.js';

export interface PermissionDecision {
  effect: 'allow' | 'ask' | 'deny';
  reason: string;
  sessionGrantKey?: string;
}

export interface EvaluationContext {
  workspace: string;
  home: string;
  /** Required to apply session-scoped grants; omitted callers receive an approval request. */
  sessionId?: string;
}

const PRIORITY: Record<PermissionEffect, number> = {
  allow: 0,
  allow_session: 1,
  ask: 2,
  deny: 3,
};

// `~\` and `${workspace}\` are separators only on Windows; on POSIX they are filename characters.
const win32Seps = () => process.platform === 'win32';
const hasHomePrefix = (v: string) => v.startsWith('~/') || (win32Seps() && v.startsWith('~\\'));

export function expandPathPattern(pattern: string, ctx: EvaluationContext): string {
  let expanded = pattern;
  if (expanded === '~') expanded = ctx.home;
  else if (hasHomePrefix(expanded)) expanded = path.join(ctx.home, expanded.slice(2));
  if (expanded === '${workspace}') expanded = ctx.workspace;
  else if (expanded.startsWith('${workspace}/') || (win32Seps() && expanded.startsWith('${workspace}\\'))) {
    expanded = path.join(ctx.workspace, expanded.slice('${workspace}/'.length));
  }
  return expanded;
}

function wildcardMatches(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`, 's');
  return expression.test(value);
}

/**
 * Canonical form for glob matching. On Windows backslashes become `/` and case is
 * folded (case-insensitive filesystem), so `~/.ssh/**` matches `C:\Users\x\.ssh\id_rsa`.
 * POSIX values are untouched.
 */
export function toGlobPath(value: string, win32 = process.platform === 'win32'): string {
  return win32 ? value.replaceAll('\\', '/').toLowerCase() : value;
}

const DOT_PLACEHOLDER = '\uE000';

/** Replace the leading dot of hidden path segments so `*` and `**` can match them. */
function revealDotSegments(value: string): string {
  return value
    .split('/')
    .map((segment) =>
      segment.startsWith('.') && segment !== '.' && segment !== '..'
        ? DOT_PLACEHOLDER + segment.slice(1)
        : segment,
    )
    .join('/');
}

/**
 * `path.matchesGlob` never lets `*` or `**` match dot segments. Restrictive rules
 * (deny, ask) must also cover hidden files and directories, e.g. the any-depth
 * `id_*` rule must match `~/.config/keys/id_rsa`, so they additionally match with
 * dot segments treated as ordinary names. Allow rules keep the stricter default so
 * they never widen into dot directories.
 */
export function pathGlobMatches(
  rawValue: string,
  rawPattern: string,
  matchDotSegments = false,
  win32 = process.platform === 'win32',
): boolean {
  const value = toGlobPath(rawValue, win32);
  const pattern = toGlobPath(rawPattern, win32);
  try {
    if (path.posix.matchesGlob(value, pattern)) return true;
    return matchDotSegments && path.posix.matchesGlob(revealDotSegments(value), revealDotSegments(pattern));
  } catch {
    return false;
  }
}

function isRestrictive(rule: PermissionRule): boolean {
  return rule.effect === 'deny' || rule.effect === 'ask';
}

function ruleMatches(rule: PermissionRule, call: NormalizedCall, ctx: EvaluationContext): boolean {
  if (rule.tool !== undefined && !wildcardMatches(call.tool, rule.tool)) return false;
  if (
    rule.path !== undefined &&
    !call.paths.some((candidate) =>
      pathGlobMatches(candidate, expandPathPattern(rule.path!, ctx), isRestrictive(rule)),
    )
  ) {
    return false;
  }
  if (rule.command !== undefined && !call.commands.some((command) => wildcardMatches(command, rule.command!))) {
    return false;
  }
  if (rule.network !== undefined && !call.hosts.some((host) => wildcardMatches(host, rule.network!))) {
    return false;
  }
  return true;
}

function pathIsWithin(candidate: string, workspace: string): boolean {
  const relative = path.relative(path.resolve(workspace), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function grantKey(call: NormalizedCall, rule: PermissionRule, ctx: EvaluationContext): string {
  const resource = rule.command
    ? call.commands.find((command) => wildcardMatches(command, rule.command!))
    : rule.path
      ? call.paths.find((candidate) =>
          pathGlobMatches(candidate, expandPathPattern(rule.path!, ctx), isRestrictive(rule)),
        )
      : rule.network
        ? call.hosts.find((host) => wildcardMatches(host, rule.network!))
        : call.commands[0] || call.paths[0] || call.hosts[0];
  return `${call.tool}:${resource ?? ''}`;
}

function decisionReason(effect: PermissionEffect, preset: PermissionPolicy['preset']): string {
  if (effect === 'deny') return 'Denied by permission policy.';
  if (effect === 'ask') return 'This operation requires approval.';
  return `Allowed by the ${preset} permission preset.`;
}

export function evaluate(
  policy: PermissionPolicy,
  call: NormalizedCall,
  ctx: EvaluationContext,
  grants: SessionGrants,
): PermissionDecision {
  if (call.tool.startsWith('mcp__tillr__') || call.tool.startsWith('mcp__helm__')) {
    return { effect: 'allow', reason: 'tillr permission tools are always allowed.' };
  }

  const preset = presetFor(policy.preset);
  const rules = [...preset.rules, ...(policy.rules ?? [])];
  // Bash hosts are evaluated via `segments` (one unit per segment/host pair);
  // `call.hosts` is only used directly for non-command tools (WebFetch, ...).
  const units: NormalizedCall[] = [
    ...call.paths.map((candidate) => ({ ...call, paths: [candidate], commands: [], hosts: [], segments: [] })),
    ...call.segments.flatMap((segment) => segment.hosts.length > 0
      ? segment.hosts.map((host) => ({
          ...call,
          paths: [],
          commands: [segment.command],
          hosts: [host],
          segments: [{ ...segment, hosts: [host] }],
        }))
      : [{ ...call, paths: [], commands: [segment.command], hosts: [], segments: [segment] }]),
    ...(call.commands.length === 0
      ? call.hosts.map((host) => ({ ...call, paths: [], commands: [], hosts: [host], segments: [] }))
      : []),
  ];
  if (units.length === 0) units.push({ ...call, paths: [], commands: [], hosts: [], segments: [] });

  const decisions = units.map((unit): PermissionDecision => {
    const matchingRules = rules.filter((rule) => ruleMatches(rule, unit, ctx));
    if (
      policy.preset === 'standard' &&
      call.kind === 'write' &&
      unit.paths.some((candidate) => !pathIsWithin(candidate, ctx.workspace))
    ) {
      matchingRules.push({ effect: 'ask', reason: 'Writes outside the workspace require approval.' });
    }
    if (
      policy.preset === 'standard' &&
      call.kind === 'exec' &&
      unit.commands.some((command) => /\$\(|`/.test(command))
    ) {
      matchingRules.push({ effect: 'ask', reason: 'Command substitution requires approval.' });
    }

    if (matchingRules.length === 0) {
      return {
        effect: preset.defaultEffect === 'allow_session' ? 'ask' : preset.defaultEffect,
        reason: decisionReason(preset.defaultEffect, policy.preset),
      };
    }

    const winner = matchingRules.reduce((mostRestrictive, rule) =>
      PRIORITY[rule.effect] > PRIORITY[mostRestrictive.effect] ? rule : mostRestrictive,
    );
    const reason = winner.reason ?? decisionReason(winner.effect, policy.preset);
    if (winner.effect === 'allow_session') {
      const callForGrant = winner.path || winner.command || winner.network ? unit : call;
      const key = grantKey(callForGrant, winner, ctx);
      if (ctx.sessionId && grants.has(ctx.sessionId, key)) {
        return { effect: 'allow', reason: 'Allowed by a session grant.' };
      }
      return { effect: 'ask', reason, sessionGrantKey: key };
    }
    return { effect: winner.effect, reason };
  });

  const rank = { allow: 0, ask: 2, deny: 3 };
  return decisions.reduce((mostRestrictive, decision) => {
    if (rank[decision.effect] > rank[mostRestrictive.effect]) return decision;
    if (
      decision.effect === 'ask' &&
      mostRestrictive.effect === 'ask' &&
      mostRestrictive.sessionGrantKey &&
      !decision.sessionGrantKey
    ) {
      return decision;
    }
    return mostRestrictive;
  });
}
