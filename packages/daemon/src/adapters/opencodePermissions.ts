import os from 'node:os';
import type { PermissionPolicy, PermissionRule } from '@tillr/shared';
import { DESTRUCTIVE_COMMANDS, presetFor } from '../permissions/presets.js';
import { spawnCommand } from '../platform/spawnCommand.js';
import { killChild } from '../platform/shell.js';
import { BROWSER_TOOL_NAMES } from '../tillrMcp/browserTools.js';

/**
 * Per-session restrictions for opencode. tillr-enabled processes use a dedicated configured server;
 * otherwise the shared background server is used. Session permission rules are applied through the API.
 * Rules are ordered and the last matching one wins.
 */
export interface OpencodeRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny';
}

export interface OpencodeRuleInput {
  disableSkills?: boolean;
  /** undefined: leave MCP servers alone; []: deny them all. */
  enabledMcps?: string[];
  /** Every MCP server known to opencode for the working directory. */
  serverNames: string[];
  /** Whether this session has the daemon-hosted `helm` MCP injected. */
  tillrEnabled?: boolean;
}

const API_TIMEOUT_MS = 15_000;
const MCP_READY_TIMEOUT_MS = 15_000;
const MCP_READY_POLL_MS = 500;
/** Session metadata key holding the tillr-owned rules last applied. */
const TILLR_RULES_KEY = 'helmRules';
// Pre-rename metadata key; still read so rules applied by older versions get cleaned up.
const LEGACY_HELM_RULES_KEY = 'shellguiHelmRules';
/** Rules of the globally disabled items, kept apart: they are removed one instance each. */
const TILLR_DISABLED_KEY = 'tillrDisabledRules';
const SKILL_RULE: OpencodeRule = { action: 'skill', resource: '*', effect: 'deny' };
const QUESTION_RULE: OpencodeRule = { action: 'question', resource: '*', effect: 'deny' };

/** opencode prefixes the tools of a server with its name, every unusual character becoming "_". */
export function mcpNamespace(serverName: string): string {
  return serverName.replace(/[^A-Za-z0-9_-]/g, '_');
}

const mcpAction = (ns: string) => `${ns}_*`;

function isSkillRule(r: OpencodeRule): boolean {
  return r.action === SKILL_RULE.action && r.resource === '*' && r.effect === 'deny';
}

export function buildOpencodeRules(input: OpencodeRuleInput): OpencodeRule[] {
  const rules: OpencodeRule[] = [];
  if (input.disableSkills) rules.push({ ...SKILL_RULE });
  if (input.tillrEnabled) rules.push({ ...QUESTION_RULE });
  if (input.enabledMcps === undefined) return rules;

  const enabledNames = new Set(input.enabledMcps);
  // namespace -> denied. Two servers can share a namespace; the restrictive choice wins.
  const byNs = new Map<string, boolean>();
  for (const name of input.serverNames) {
    const ns = mcpNamespace(name);
    const injectedTillrNamespace = input.tillrEnabled && ns === mcpNamespace('tillr');
    const denied = injectedTillrNamespace ? false : !enabledNames.has(name);
    byNs.set(ns, (byNs.get(ns) ?? false) || denied);
  }
  const deniedNs = [...byNs].filter(([, denied]) => denied).map(([ns]) => ns);
  const mcpRules: Array<{ ns: string; effect: 'allow' | 'deny' }> = [];
  for (const [ns, denied] of byNs) {
    if (denied) {
      mcpRules.push({ ns, effect: 'deny' });
    } else if (deniedNs.some((d) => ns.startsWith(`${d}_`))) {
      // "foo_*" would also hit the enabled server "foo_bar": re-allow it afterwards.
      mcpRules.push({ ns, effect: 'allow' });
    }
  }
  // A tool is matched by its own namespace rule and by every shorter prefix namespace; the longest
  // one must come last so that it wins.
  mcpRules.sort((a, b) => a.ns.length - b.ns.length || a.ns.localeCompare(b.ns));
  for (const r of mcpRules) rules.push({ action: mcpAction(r.ns), resource: '*', effect: r.effect });
  return rules;
}

export interface PolicyRuleOptions {
  workspace: string;
  home: string;
}

const DESTRUCTIVE_SET = new Set<string>(DESTRUCTIVE_COMMANDS);

function expandPath(pattern: string, { workspace, home }: PolicyRuleOptions): string {
  return pattern.replace(/\$\{workspace\}/g, workspace).replace(/^~(?=\/|$)/, home);
}

function opencodeEffect(effect: PermissionRule['effect']): OpencodeRule['effect'] {
  return effect === 'allow' || effect === 'allow_session' ? 'allow' : 'deny';
}

function opencodeToolAction(tool: string): string {
  const normalized = tool.toLowerCase();
  if (['read', 'glob', 'grep', 'webfetch', 'websearch'].includes(normalized)) return normalized;
  if (['edit', 'write', 'multiedit', 'notebookedit'].includes(normalized)) return 'edit';
  if (['ls', 'notebookread'].includes(normalized)) return 'glob';
  if (normalized === 'bash') return 'shell';
  return normalized;
}

function appendPolicyRule(
  target: OpencodeRule[],
  rule: PermissionRule,
  options: PolicyRuleOptions,
): void {
  const effect = opencodeEffect(rule.effect);
  if (rule.tool) {
    // A tool-scoped rule only affects that tool's action, optionally narrowed to the path.
    target.push({
      action: opencodeToolAction(rule.tool),
      resource: rule.path ? expandPath(rule.path, options) : '*',
      effect,
    });
  } else if (rule.path) {
    const resource = expandPath(rule.path, options);
    target.push({ action: 'read', resource, effect }, { action: 'edit', resource, effect });
  }
  if (rule.command) target.push({ action: 'shell', resource: rule.command, effect });
  if (rule.network) {
    target.push(
      { action: 'webfetch', resource: rule.network, effect },
      { action: 'websearch', resource: rule.network, effect },
    );
  }
}

/** Plan mode is read-only, i.e. at least as strict as the `strict` preset. */
export function effectivePolicy(policy: PermissionPolicy, permissionMode?: string): PermissionPolicy {
  return permissionMode === 'plan' && policy.preset !== 'strict' ? { ...policy, preset: 'strict' } : policy;
}

/**
 * Translates the tillr permission policy to OpenCode's session-scoped permission rules. OpenCode is
 * last-match-wins, so allows come first and every deny (preset, strict, explicit deny/ask) last,
 * which keeps tillr's deny > ask > allow precedence.
 */
export function buildPolicyRules(policy: PermissionPolicy, options: PolicyRuleOptions): OpencodeRule[] {
  const allows: OpencodeRule[] = [];
  const denies: OpencodeRule[] = [];
  for (const rule of presetFor(policy.preset).rules) {
    if (rule.effect === 'deny' || (policy.preset === 'standard' && rule.command && DESTRUCTIVE_SET.has(rule.command))) {
      appendPolicyRule(denies, rule, options);
    }
  }
  for (const rule of policy.rules ?? []) {
    appendPolicyRule(opencodeEffect(rule.effect) === 'allow' ? allows : denies, rule, options);
  }
  if (policy.preset === 'strict') {
    denies.push(
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'webfetch', resource: '*', effect: 'deny' },
      { action: 'websearch', resource: '*', effect: 'deny' },
    );
  }

  const unique = new Map<string, OpencodeRule>();
  for (const rule of [...allows, ...denies]) unique.set(`${rule.action}\0${rule.resource}\0${rule.effect}`, rule);
  return [...unique.values()];
}

/** Removes the rules this module owns from the rules of an existing session, keeping foreign ones. */
export function stripOwnedRules(
  existing: OpencodeRule[],
  serverNames: string[],
  policyRules: OpencodeRule[] = [],
): OpencodeRule[] {
  const owned = new Set(serverNames.map((n) => mcpAction(mcpNamespace(n))));
  const ownedPolicy = new Set(policyRules.map((r) => `${r.action}\0${r.resource}\0${r.effect}`));
  return existing.filter(
    (r) =>
      !isSkillRule(r) &&
      !(r.resource === '*' && owned.has(r.action)) &&
      !ownedPolicy.has(`${r.action}\0${r.resource}\0${r.effect}`),
  );
}

/** Rules that may belong to an MCP server, used to decide whether the server list is needed. */
function hasMcpLikeRule(rules: OpencodeRule[]): boolean {
  return rules.some((r) => r.resource === '*' && r.action.endsWith('_*'));
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sameRules(a: OpencodeRule[], b: OpencodeRule[]): boolean {
  return stable(a) === stable(b);
}

/** `opencode api <METHOD> <path> [-d json]`; resolves the parsed stdout (undefined when empty). */
export function opencodeApi(
  binary: string,
  cwd: string,
  method: string,
  apiPath: string,
  body: unknown,
  signal?: AbortSignal,
  env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: '0' },
  server?: string,
): Promise<any> {
  const args = ['api'];
  if (server) args.push('--server', server);
  args.push(method, apiPath);
  if (body !== undefined) args.push('-d', JSON.stringify(body));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`opencode api ${method} ${apiPath} failed: aborted`));
      return;
    }
    // spawnCommand (not execFile) so npm .cmd shims resolve on Windows.
    let child: ReturnType<typeof spawnCommand>;
    try {
      child = spawnCommand(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new Error(`opencode api ${method} ${apiPath} failed: ${(err as Error).message}`));
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const fail = (detail: string) => done(() => reject(new Error(`opencode api ${method} ${apiPath} failed: ${detail}`)));
    // Reject only after the child is gone, so callers (and temp dir cleanup) never see it still running.
    let killReason: string | undefined;
    const afterKill = (detail: string) => {
      if (killReason) return; // already killing: no repeated taskkill, the first reason wins
      killReason = detail;
      const killed = killChild(child);
      if (killed) void killed.then(() => fail(detail));
      else fail(detail);
    };
    const onAbort = () => afterKill('aborted');
    const timer = setTimeout(() => {
      afterKill(`timed out after ${API_TIMEOUT_MS}ms`);
    }, API_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    const MAX = 16 * 1024 * 1024;
    child.stdout!.on('data', (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > MAX) {
        afterKill('output too large');
        return;
      }
      out.push(c);
    });
    child.stderr!.on('data', (c: Buffer) => {
      err.push(c);
      errBytes += c.length;
      while (errBytes > 4000 && err.length > 1) errBytes -= err.shift()!.length;
    });
    // Once a kill is pending, only the kill outcome settles the call (close can precede taskkill's exit).
    child.on('error', (e) => {
      if (!killReason) fail(e.message);
    });
    child.on('close', (code, sig) => {
      if (killReason) return;
      if (code !== 0) {
        const detail = Buffer.concat(err).toString('utf8').trim();
        return fail(detail || (code === null ? `terminated by signal ${sig}` : `exit code ${code}`));
      }
      const text = Buffer.concat(out).toString('utf8').trim();
      done(() => {
        if (!text) return resolve(undefined);
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`opencode api ${method} ${apiPath} returned invalid JSON`));
        }
      });
    });
  });
}

async function listServerNames(
  binary: string,
  cwd: string,
  signal?: AbortSignal,
  env?: Record<string, string | undefined>,
  server?: string,
  waitForTillr?: boolean,
): Promise<string[]> {
  const list = async () => {
    const res = await opencodeApi(
      binary,
      cwd,
      'GET',
      `/api/mcp?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`,
      undefined,
      signal,
      env,
      server,
    );
    const data = res?.data;
    if (!Array.isArray(data)) throw new Error('opencode api returned an unexpected MCP list');
    return data.map((s: any) => s?.name).filter((n: unknown): n is string => typeof n === 'string');
  };

  if (!server || !waitForTillr) return list();
  const deadline = Date.now() + MCP_READY_TIMEOUT_MS;
  while (true) {
    const names = await list();
    if (names.includes('tillr')) return names;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('opencode tillr MCP did not become ready before timeout');
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error('opencode MCP readiness check was aborted'));
      const timer = setTimeout(() => finish(), Math.min(MCP_READY_POLL_MS, remaining));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** `rule` restricted to the tools of server namespace `ns`, never matching more than it did there. */
function scopeRule(rule: OpencodeRule, ns: string): OpencodeRule | undefined {
  const prefix = `${ns}_`;
  if (rule.action.startsWith(prefix)) return rule;
  const pattern = new RegExp(`^${rule.action.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  // A trailing "*" that matches the prefix covers the whole server.
  if (rule.action.endsWith('*') && pattern.test(`${prefix}\0`)) return { ...rule, action: mcpAction(ns) };
  // Partial globs such as "*_write": restrict the whole server, or drop an allow.
  if (rule.action.includes('*') && rule.effect !== 'allow') return { ...rule, action: mcpAction(ns) };
  return undefined;
}

/**
 * Deny rules for globally disabled items, to be appended to `base`. The deny of "foo_*" also hits
 * "foo_bar", which gets back only the rules of `base` that already applied to it. Longer namespaces
 * come later, so they win.
 */
export function buildDisabledRules(
  input: { disabledMcps?: string[]; disabledSkills?: string[] },
  serverNames: string[],
  base: OpencodeRule[] = [],
): OpencodeRule[] {
  const rules: OpencodeRule[] = (input.disabledSkills ?? []).map((name) => ({ action: 'skill', resource: name, effect: 'deny' }));
  const denied = new Set((input.disabledMcps ?? []).map(mcpNamespace));
  const overlapping = serverNames
    .map(mcpNamespace)
    .filter((ns) => !denied.has(ns) && [...denied].some((d) => ns.startsWith(`${d}_`)));
  for (const ns of [...new Set([...denied, ...overlapping])].sort((a, b) => a.length - b.length)) {
    if (denied.has(ns)) rules.push({ action: mcpAction(ns), resource: '*', effect: 'deny' });
    else rules.push(...base.flatMap((rule) => scopeRule(rule, ns) ?? []));
  }
  return rules;
}

/** Removes one instance of each rule, from the end: equal rules of the user are kept. */
function removeAppended(existing: OpencodeRule[], appended: OpencodeRule[]): OpencodeRule[] {
  const rest = [...existing];
  for (const rule of [...appended].reverse()) {
    let i = rest.length - 1;
    while (i >= 0 && !(rest[i]!.action === rule.action && rest[i]!.resource === rule.resource && rest[i]!.effect === rule.effect)) i--;
    if (i >= 0) rest.splice(i, 1);
  }
  return rest;
}

export interface PrepareSessionInput {
  binary: string;
  cwd: string;
  /** Existing session to update; absent for a new chat. */
  sessionId?: string;
  disableSkills?: boolean;
  enabledMcps?: string[];
  /** Server ids turned off globally, denied even when opencode's own config defines them. */
  disabledMcps?: string[];
  /** Skill names turned off globally. */
  disabledSkills?: string[];
  permissionPolicy?: PermissionPolicy;
  permissionMode?: string;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  server?: string;
  tillrEnabled?: boolean;
  /** Allow the tillr browser tools: consent is enforced by the extension. */
  browserTools?: boolean;
}

export const wantsRestrictions = (i: {
  disableSkills?: boolean;
  enabledMcps?: string[];
  disabledMcps?: string[];
  disabledSkills?: string[];
  permissionPolicy?: PermissionPolicy;
  tillrEnabled?: boolean;
}): boolean =>
  Boolean(i.disableSkills) ||
  Boolean(i.disabledMcps?.length) ||
  Boolean(i.disabledSkills?.length) ||
  i.enabledMcps !== undefined ||
  i.permissionPolicy !== undefined ||
  Boolean(i.tillrEnabled);

/**
 * Applies the rules before a turn. For a new chat with restrictions it creates the session (and
 * returns its id); for a resumed chat it replaces the rules we own and keeps the foreign ones.
 * A new chat without restrictions needs no call and returns undefined.
 */
export async function prepareOpencodeSession(input: PrepareSessionInput): Promise<string | undefined> {
  const { binary, cwd, signal, env, server } = input;
  const restricted = wantsRestrictions(input);
  const policyOptions = { workspace: cwd, home: env?.HOME || os.homedir() };
  const policyRules = input.permissionPolicy
    ? buildPolicyRules(effectivePolicy(input.permissionPolicy, input.permissionMode), policyOptions)
    : [];
  const fallbackOwned = [
    ...policyRules,
    ...(['standard', 'strict', 'bypass'] as const).flatMap((preset) =>
      buildPolicyRules({ preset }, policyOptions),
    ),
  ];
  const questionRules = input.tillrEnabled ? [QUESTION_RULE] : [];
  // Placed before the policy rules (last match wins), so an explicit tillr deny still applies.
  const browserRules: OpencodeRule[] = input.browserTools
    ? BROWSER_TOOL_NAMES.map((name) => ({ action: `${mcpNamespace('tillr')}_${name}`, resource: '*', effect: 'allow' }))
    : [];
  const hasDisabled = Boolean(input.disabledMcps?.length || input.disabledSkills?.length);
  const ownedMetadataRules = [...questionRules, ...browserRules, ...policyRules];

  if (!input.sessionId) {
    if (!restricted) {
      if (server && input.tillrEnabled) await listServerNames(binary, cwd, signal, env, server, input.tillrEnabled);
      return undefined;
    }
    const serverNames =
      input.server !== undefined || input.enabledMcps !== undefined || input.disabledMcps?.length
        ? await listServerNames(binary, cwd, signal, env, server, input.tillrEnabled)
        : [];
    const base = [
      ...buildOpencodeRules({
        disableSkills: input.disableSkills,
        enabledMcps: input.enabledMcps,
        serverNames,
        tillrEnabled: input.tillrEnabled,
      }),
      ...browserRules,
      ...policyRules,
    ];
    const disabledRules = buildDisabledRules(input, serverNames, base);
    const permissions = [...base, ...disabledRules];
    const metadata = {
      [TILLR_RULES_KEY]: ownedMetadataRules,
      ...(hasDisabled ? { [TILLR_DISABLED_KEY]: disabledRules } : {}),
    };
    const res = await opencodeApi(
      binary,
      cwd,
      'POST',
      '/api/session',
      {
        location: { directory: cwd },
        permissions,
        ...(input.permissionPolicy || input.tillrEnabled || hasDisabled ? { metadata } : {}),
      },
      signal,
      env,
      server,
    );
    const id = res?.data?.id;
    if (typeof id !== 'string' || !id) throw new Error('opencode api did not return a session id');
    return id;
  }

  const sessionPath = `/api/session/${encodeURIComponent(input.sessionId)}`;
  const session = await opencodeApi(binary, cwd, 'GET', sessionPath, undefined, signal, env, server);
  const existing: OpencodeRule[] = Array.isArray(session?.data?.permissions)
    ? session.data.permissions
    : [];
  // Exact set of tillr rules applied last time (metadata), else the bare presets as a fallback.
  const stored = session?.data?.metadata?.[TILLR_RULES_KEY] ?? session?.data?.metadata?.[LEGACY_HELM_RULES_KEY];
  const ownedPolicyRules: OpencodeRule[] = Array.isArray(stored)
    ? [...(stored as OpencodeRule[]), ...browserRules, ...policyRules]
    : fallbackOwned;
  const needNames =
    server !== undefined || input.enabledMcps !== undefined || Boolean(input.disabledMcps?.length) || hasMcpLikeRule(existing);
  const serverNames = needNames ? await listServerNames(binary, cwd, signal, env, server, input.tillrEnabled) : [];
  if (!restricted && existing.length === 0) return undefined;
  const storedDisabled: OpencodeRule[] = Array.isArray(session?.data?.metadata?.[TILLR_DISABLED_KEY])
    ? session.data.metadata[TILLR_DISABLED_KEY]
    : [];
  const base = [
    ...stripOwnedRules(removeAppended(existing, storedDisabled), serverNames, ownedPolicyRules),
    ...buildOpencodeRules({
      disableSkills: input.disableSkills,
      enabledMcps: input.enabledMcps,
      serverNames,
      tillrEnabled: input.tillrEnabled,
    }),
    ...browserRules,
    ...policyRules,
  ];
  const disabledRules = buildDisabledRules(input, serverNames, base);
  const next = [...base, ...disabledRules];
  const writeOwned = Boolean(input.permissionPolicy || input.tillrEnabled || Array.isArray(stored));
  const writeDisabled = hasDisabled || storedDisabled.length > 0;
  const metadata = {
    ...(writeOwned ? { [TILLR_RULES_KEY]: ownedMetadataRules } : {}),
    ...(writeDisabled ? { [TILLR_DISABLED_KEY]: disabledRules } : {}),
  };
  const metadataSame =
    (Array.isArray(stored) ? sameRules(stored, ownedMetadataRules) : ownedMetadataRules.length === 0) &&
    sameRules(storedDisabled, disabledRules);
  if (!sameRules(existing, next) || !metadataSame) {
    // Preserve unrelated metadata keys in case PATCH replaces the whole object instead of merging.
    const currentMetadata = session?.data?.metadata;
    const mergedMetadata = {
      ...(currentMetadata && typeof currentMetadata === 'object' && !Array.isArray(currentMetadata) ? currentMetadata : {}),
      ...metadata,
    };
    await opencodeApi(
      binary,
      cwd,
      'PATCH',
      sessionPath,
      {
        permissions: next,
        ...(writeOwned || writeDisabled ? { metadata: mergedMetadata } : {}),
      },
      signal,
      env,
      server,
    );
  }
  return undefined;
}
