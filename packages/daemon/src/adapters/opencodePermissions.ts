import { execFile } from 'node:child_process';

/**
 * Per-session restrictions for opencode. Helm-enabled processes use a dedicated configured server;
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
  helmEnabled?: boolean;
}

const API_TIMEOUT_MS = 15_000;
const MCP_READY_TIMEOUT_MS = 15_000;
const MCP_READY_POLL_MS = 500;
const SKILL_RULE: OpencodeRule = { action: 'skill', resource: '*', effect: 'deny' };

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
  if (input.enabledMcps === undefined) return rules;

  const enabledNames = new Set(input.enabledMcps);
  // namespace -> denied. Two servers can share a namespace; the restrictive choice wins.
  const byNs = new Map<string, boolean>();
  for (const name of input.serverNames) {
    const ns = mcpNamespace(name);
    const injectedHelmNamespace = input.helmEnabled && ns === mcpNamespace('helm');
    const denied = injectedHelmNamespace ? false : !enabledNames.has(name);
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

/** Removes the rules this module owns from the rules of an existing session, keeping foreign ones. */
export function stripOwnedRules(existing: OpencodeRule[], serverNames: string[]): OpencodeRule[] {
  const owned = new Set(serverNames.map((n) => mcpAction(mcpNamespace(n))));
  return existing.filter((r) => !isSkillRule(r) && !(r.resource === '*' && owned.has(r.action)));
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
    execFile(
      binary,
      args,
      {
        cwd,
        timeout: API_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        signal,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim() || err.message;
          reject(new Error(`opencode api ${method} ${apiPath} failed: ${detail}`));
          return;
        }
        const text = String(stdout).trim();
        if (!text) return resolve(undefined);
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`opencode api ${method} ${apiPath} returned invalid JSON`));
        }
      },
    );
  });
}

async function listServerNames(
  binary: string,
  cwd: string,
  signal?: AbortSignal,
  env?: Record<string, string | undefined>,
  server?: string,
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

  if (!server) return list();
  const deadline = Date.now() + MCP_READY_TIMEOUT_MS;
  while (true) {
    const names = await list();
    if (names.includes('helm')) return names;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('opencode helm MCP did not become ready before timeout');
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

export interface PrepareSessionInput {
  binary: string;
  cwd: string;
  /** Existing session to update; absent for a new chat. */
  sessionId?: string;
  disableSkills?: boolean;
  enabledMcps?: string[];
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  server?: string;
  helmEnabled?: boolean;
}

export const wantsRestrictions = (i: { disableSkills?: boolean; enabledMcps?: string[] }): boolean =>
  Boolean(i.disableSkills) || i.enabledMcps !== undefined;

/**
 * Applies the rules before a turn. For a new chat with restrictions it creates the session (and
 * returns its id); for a resumed chat it replaces the rules we own and keeps the foreign ones.
 * A new chat without restrictions needs no call and returns undefined.
 */
export async function prepareOpencodeSession(input: PrepareSessionInput): Promise<string | undefined> {
  const { binary, cwd, signal, env, server } = input;
  const restricted = wantsRestrictions(input);

  if (!input.sessionId) {
    if (!restricted) {
      if (server) await listServerNames(binary, cwd, signal, env, server);
      return undefined;
    }
    const serverNames =
      input.server !== undefined || input.enabledMcps !== undefined
        ? await listServerNames(binary, cwd, signal, env, server)
        : [];
    const permissions = buildOpencodeRules({
      disableSkills: input.disableSkills,
      enabledMcps: input.enabledMcps,
      serverNames,
      helmEnabled: input.helmEnabled,
    });
    const res = await opencodeApi(
      binary,
      cwd,
      'POST',
      '/api/session',
      { location: { directory: cwd }, permissions },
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
  const needNames = server !== undefined || input.enabledMcps !== undefined || hasMcpLikeRule(existing);
  const serverNames = needNames ? await listServerNames(binary, cwd, signal, env, server) : [];
  if (!restricted && existing.length === 0) return undefined;
  const next = [
    ...stripOwnedRules(existing, serverNames),
    ...buildOpencodeRules({
      disableSkills: input.disableSkills,
      enabledMcps: input.enabledMcps,
      serverNames,
      helmEnabled: input.helmEnabled,
    }),
  ];
  if (!sameRules(existing, next)) {
    await opencodeApi(binary, cwd, 'PATCH', sessionPath, { permissions: next }, signal, env, server);
  }
  return undefined;
}
