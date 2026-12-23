import {
  MANAGED_MCP_ENGINES,
  MANAGED_MCP_REDACTED,
  type AgentType,
  type ManagedMcpConfig,
  type ManagedMcpHttp,
  type ManagedMcpServer,
  type ManagedMcpServers,
  type ManagedMcpStdio,
  type PermissionPolicy,
} from '@tillr/shared';
import { isAgentType } from './agents.js';

export { MANAGED_MCP_ENGINES };
export type { ManagedMcpStdio, ManagedMcpHttp, ManagedMcpServer, ManagedMcpServers, ManagedMcpConfig };
export const REDACTED = MANAGED_MCP_REDACTED;

/** Server ids owned by the daemon-hosted MCP server (`helm` is its pre-rename name). */
const RESERVED_IDS = new Set(['tillr', 'helm']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Masks URL userinfo and query values (they can carry tokens). */
export function maskUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username) url.username = REDACTED;
    if (url.password) url.password = REDACTED;
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, REDACTED);
    return url.toString();
  } catch {
    return raw;
  }
}

function urlHasPlaceholder(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.username === REDACTED || url.password === REDACTED || [...url.searchParams.values()].includes(REDACTED);
  } catch {
    return false;
  }
}
const BAD_TEXT_RE = /[\r\n\0]/;

/** Effective set for an engine, optionally filtered by the per-chat `enabledMcps` selection. */
export function resolveManagedMcp(
  config: ManagedMcpConfig | undefined,
  agent: AgentType,
  enabledMcps?: string[],
): ManagedMcpServers {
  const merged: ManagedMcpServers = { ...(config?.common ?? {}), ...(config?.engines?.[agent] ?? {}) };
  if (!enabledMcps) return merged;
  const allowed = new Set(enabledMcps);
  return Object.fromEntries(Object.entries(merged).filter(([id]) => allowed.has(id)));
}

/** Allow rules for servers flagged `autoAllow`. */
export function autoAllowRules(servers: ManagedMcpServers): NonNullable<PermissionPolicy['rules']> {
  return Object.entries(servers)
    .filter(([, server]) => server.autoAllow)
    .map(([id]) => ({ effect: 'allow' as const, tool: `mcp__${id}__*`, reason: 'Allowed by tillr MCP server config.' }));
}

/** Claude `--mcp-config` entry. */
export function toClaudeMcpEntry(server: ManagedMcpServer): Record<string, unknown> {
  return server.type === 'http'
    ? { type: 'http', url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
    : {
        type: 'stdio',
        command: server.command,
        ...(server.args ? { args: server.args } : {}),
        ...(server.env ? { env: server.env } : {}),
      };
}

const pairs = (record?: Record<string, string>) =>
  Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));

/** ACP `mcpServers` entry (name/value pair lists). */
export function toAcpMcpEntry(id: string, server: ManagedMcpServer): Record<string, unknown> {
  return server.type === 'http'
    ? { type: 'http', name: id, url: server.url, headers: pairs(server.headers) }
    : { name: id, command: server.command, args: server.args ?? [], env: pairs(server.env) };
}

/**
 * Note: stdio `args` are returned unmasked, so secrets belong in `env` (stdio) or `headers` (http),
 * never in args or URLs. URL userinfo/query values are still masked as a safety net.
 */
export function redactManagedMcp(config: ManagedMcpConfig | undefined): ManagedMcpConfig {
  const redactServers = (servers: ManagedMcpServers): ManagedMcpServers =>
    Object.fromEntries(
      Object.entries(servers).map(([id, server]) => {
        const mask = (record?: Record<string, string>) =>
          Object.fromEntries(Object.keys(record ?? {}).map((key) => [key, REDACTED]));
        return [
          id,
          server.type === 'http'
            ? { ...server, url: maskUrl(server.url), ...(server.headers ? { headers: mask(server.headers) } : {}) }
            : { ...server, ...(server.env ? { env: mask(server.env) } : {}) },
        ];
      }),
    );
  return {
    common: redactServers(config?.common ?? {}),
    engines: Object.fromEntries(
      Object.entries(config?.engines ?? {}).map(([agent, servers]) => [agent, redactServers(servers ?? {})]),
    ),
  };
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function validateStringRecord(value: unknown, label: string): Result<Record<string, string> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: `${label} must be an object` };
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!key || BAD_TEXT_RE.test(key) || typeof val !== 'string' || BAD_TEXT_RE.test(val)) {
      return { ok: false, error: `${label} contains an invalid entry` };
    }
    out[key] = val;
  }
  return { ok: true, value: out };
}

function validateServers(value: unknown, label: string, previous: ManagedMcpServers[]): Result<ManagedMcpServers> {
  if (value === undefined) return { ok: true, value: {} };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: `${label} must be an object` };
  const out: ManagedMcpServers = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!ID_RE.test(id) || RESERVED_IDS.has(id) || id.includes('__')) return { ok: false, error: `${label}: invalid server id` };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: `${label}.${id} must be an object` };
    const entry = raw as Record<string, unknown>;
    if (entry.autoAllow !== undefined && typeof entry.autoAllow !== 'boolean') {
      return { ok: false, error: `${label}.${id}.autoAllow must be a boolean` };
    }
    const autoAllow = entry.autoAllow === true ? { autoAllow: true } : {};
    // Same scope first, then other scopes, so moving a server keeps its stored secrets.
    const prev = previous.map((scope) => scope[id]).find((entry) => entry !== undefined);
    // Redacted placeholders keep the stored secret for that key.
    const restore = (record: Record<string, string> | undefined, stored?: Record<string, string>) => {
      if (!record) return { value: undefined };
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(record)) {
        if (v === REDACTED) {
          if (stored?.[k] === undefined) return { error: `${label}.${id}: "${k}" has no stored value to keep` };
          out[k] = stored[k]!;
        } else out[k] = v;
      }
      return { value: out };
    };
    if (entry.type === 'http') {
      if (typeof entry.url !== 'string') return { ok: false, error: `${label}.${id}.url is required` };
      let url: URL;
      try { url = new URL(entry.url); } catch { return { ok: false, error: `${label}.${id}.url is invalid` }; }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: `${label}.${id}.url must be http(s)` };
      const headers = validateStringRecord(entry.headers, `${label}.${id}.headers`);
      if (!headers.ok) return headers;
      const stored = prev?.type === 'http' ? prev.headers : undefined;
      const resolved = restore(headers.value, stored);
      if (resolved.error) return { ok: false, error: resolved.error };
      let finalUrl = entry.url;
      if (prev?.type === 'http' && maskUrl(prev.url) === entry.url) finalUrl = prev.url;
      else if (urlHasPlaceholder(entry.url)) return { ok: false, error: `${label}.${id}.url has a masked value with no stored match` };
      out[id] = { type: 'http', url: finalUrl, ...(resolved.value ? { headers: resolved.value } : {}), ...autoAllow };
    } else if (entry.type === 'stdio') {
      if (typeof entry.command !== 'string' || !entry.command.trim() || BAD_TEXT_RE.test(entry.command)) {
        return { ok: false, error: `${label}.${id}.command is required` };
      }
      if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== 'string' || a.includes('\0')))) {
        return { ok: false, error: `${label}.${id}.args must be a string array` };
      }
      const env = validateStringRecord(entry.env, `${label}.${id}.env`);
      if (!env.ok) return env;
      const stored = prev?.type === 'stdio' ? prev.env : undefined;
      const resolved = restore(env.value, stored);
      if (resolved.error) return { ok: false, error: resolved.error };
      out[id] = {
        type: 'stdio',
        command: entry.command,
        ...(entry.args ? { args: entry.args as string[] } : {}),
        ...(resolved.value ? { env: resolved.value } : {}),
        ...autoAllow,
      };
    } else {
      return { ok: false, error: `${label}.${id}.type must be "stdio" or "http"` };
    }
  }
  return { ok: true, value: out };
}

/** Previous scopes ordered by lookup priority: the scope itself, then common, then each engine. */
function scopesFor(previous: ManagedMcpConfig | undefined, agent: AgentType | undefined): ManagedMcpServers[] {
  if (!previous) return [];
  const own = agent ? previous.engines?.[agent] : previous.common;
  const others = [previous.common, ...Object.entries(previous.engines ?? {}).filter(([a]) => a !== agent).map(([, s]) => s)];
  return [own, ...others].filter((s): s is ManagedMcpServers => !!s);
}

/** Validates an API/config payload; `previous` lets redacted placeholders keep stored secrets. */
export function validateManagedMcp(value: unknown, previous?: ManagedMcpConfig): Result<ManagedMcpConfig | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'mcpServers must be an object' };
  const body = value as Record<string, unknown>;
  const common = validateServers(body.common, 'common', scopesFor(previous, undefined));
  if (!common.ok) return common;
  const engines: Partial<Record<AgentType, ManagedMcpServers>> = {};
  if (body.engines !== undefined) {
    if (!body.engines || typeof body.engines !== 'object' || Array.isArray(body.engines)) {
      return { ok: false, error: 'engines must be an object' };
    }
    for (const [agent, servers] of Object.entries(body.engines)) {
      if (!isAgentType(agent)) return { ok: false, error: `engines: unknown agent ${agent}` };
      const result = validateServers(servers, `engines.${agent}`, scopesFor(previous, agent));
      if (!result.ok) return result;
      if (Object.keys(result.value).length > 0) engines[agent] = result.value;
    }
  }
  if (Object.keys(common.value).length === 0 && Object.keys(engines).length === 0) return { ok: true, value: undefined };
  return {
    ok: true,
    value: {
      ...(Object.keys(common.value).length > 0 ? { common: common.value } : {}),
      ...(Object.keys(engines).length > 0 ? { engines } : {}),
    },
  };
}
