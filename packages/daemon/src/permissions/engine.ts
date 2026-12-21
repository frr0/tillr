import path from 'node:path';
import type { PermissionEffect, PermissionPolicy, PermissionRule } from '@shellgui/shared';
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

function expandPathPattern(pattern: string, ctx: EvaluationContext): string {
  let expanded = pattern;
  if (expanded === '~') expanded = ctx.home;
  else if (expanded.startsWith('~/')) expanded = path.join(ctx.home, expanded.slice(2));
  if (expanded === '${workspace}') expanded = ctx.workspace;
  else if (expanded.startsWith('${workspace}/')) {
    expanded = path.join(ctx.workspace, expanded.slice('${workspace}/'.length));
  }
  return expanded;
}

function globMatches(value: string, pattern: string): boolean {
  try {
    return path.matchesGlob(value, pattern);
  } catch {
    return false;
  }
}

function ruleMatches(rule: PermissionRule, call: NormalizedCall, ctx: EvaluationContext): boolean {
  if (rule.tool !== undefined && !globMatches(call.tool, rule.tool)) return false;
  if (
    rule.path !== undefined &&
    !call.paths.some((candidate) => globMatches(candidate, expandPathPattern(rule.path!, ctx)))
  ) {
    return false;
  }
  if (rule.command !== undefined && !call.commands.some((command) => globMatches(command, rule.command!))) {
    return false;
  }
  if (rule.network !== undefined && !call.hosts.some((host) => globMatches(host, rule.network!))) {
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
    ? call.commands.find((command) => globMatches(command, rule.command!))
    : rule.path
      ? call.paths.find((candidate) => globMatches(candidate, expandPathPattern(rule.path!, ctx)))
      : rule.network
        ? call.hosts.find((host) => globMatches(host, rule.network!))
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
  if (call.tool.startsWith('mcp__helm__')) {
    return { effect: 'allow', reason: 'Helm permission tools are always allowed.' };
  }

  const preset = presetFor(policy.preset);
  const matchingRules = [...preset.rules, ...(policy.rules ?? [])].filter((rule) =>
    ruleMatches(rule, call, ctx),
  );
  if (policy.preset === 'standard' && call.kind === 'write' && call.paths.some((candidate) => !pathIsWithin(candidate, ctx.workspace))) {
    matchingRules.push({
      effect: 'ask',
      reason: 'Writes outside the workspace require approval.',
    });
  }
  if (policy.preset === 'standard' && call.kind === 'exec' && call.commands.some((command) => /\$\(|`/.test(command))) {
    matchingRules.push({
      effect: 'ask',
      reason: 'Command substitution requires approval.',
    });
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
    const key = grantKey(call, winner, ctx);
    if (ctx.sessionId && grants.has(ctx.sessionId, key)) {
      return { effect: 'allow', reason: 'Allowed by a session grant.' };
    }
    return { effect: 'ask', reason, sessionGrantKey: key };
  }
  return { effect: winner.effect, reason };
}
