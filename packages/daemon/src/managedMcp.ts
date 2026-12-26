import fs from 'node:fs';
import path from 'node:path';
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
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CODEX_ENV_DENYLIST = new Set([
  'PATH',
  'HOME',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'BASH_ENV',
  'SHELL',
  'ENV',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);
// Proxy variables are matched case-insensitively (http_proxy and HTTP_PROXY are both honored by tools).
const CODEX_ENV_DENYLIST_CI = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
const CODEX_ENV_DENY_PREFIXES = ['OPENAI_', 'CODEX_', 'DYLD_', 'LD_', 'TILLR_', 'HELM_'];

function isDeniedCodexEnv(name: string): boolean {
  return (
    CODEX_ENV_DENYLIST.has(name) ||
    CODEX_ENV_DENYLIST_CI.has(name.toUpperCase()) ||
    CODEX_ENV_DENY_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** Valid TOML 1.0 basic string (JSON.stringify leaves DEL U+007F unescaped). */
export function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\x7f/g, '\\u007f');
}

export function tomlStringArray(values: string[]): string {
  return `[${values.map(tomlString).join(',')}]`;
}

function isInjectableId(id: string): boolean {
  return ID_RE.test(id) && !RESERVED_IDS.has(id);
}

/**
 * OpenCode `mcp` config fragment plus synthetic env vars referenced via `{env:TILLR_MCP_VAR_<n>}`,
 * so secrets never appear verbatim in `OPENCODE_CONFIG_CONTENT`.
 */
export function toOpencodeMcpConfig(servers: ManagedMcpServers): {
  mcp: Record<string, unknown>;
  env: Record<string, string>;
} {
  const mcp: Record<string, unknown> = {};
  const env: Record<string, string> = {};
  let idx = 0;
  const stash = (value: string): string => {
    const key = `TILLR_MCP_VAR_${idx++}`;
    // OpenCode substitutes {env:VAR} into the raw config text before JSON parsing (older versions never
    // escape; newer ones only escape when the raw text fails to parse). Store the JSON-escaped form so the
    // substituted text is always a valid string literal that parses back to the original value.
    env[key] = JSON.stringify(value).slice(1, -1);
    return `{env:${key}}`;
  };
  for (const [id, server] of Object.entries(servers)) {
    if (!isInjectableId(id)) continue;
    if (server.type === 'http') {
      let headers: Record<string, string> | undefined;
      if (server.headers && Object.keys(server.headers).length > 0) {
        headers = {};
        for (const [name, value] of Object.entries(server.headers)) {
          if (!name || BAD_TEXT_RE.test(name) || BAD_TEXT_RE.test(value)) continue;
          headers[name] = stash(value);
        }
        if (Object.keys(headers).length === 0) headers = undefined;
      }
      mcp[id] = {
        type: 'remote',
        url: server.url,
        enabled: true,
        ...(headers ? { headers } : {}),
      };
    } else {
      let environment: Record<string, string> | undefined;
      if (server.env && Object.keys(server.env).length > 0) {
        environment = {};
        for (const [name, value] of Object.entries(server.env)) {
          if (!name || BAD_TEXT_RE.test(name) || BAD_TEXT_RE.test(value)) continue;
          environment[name] = stash(value);
        }
        if (Object.keys(environment).length === 0) environment = undefined;
      }
      mcp[id] = {
        type: 'local',
        command: [server.command, ...(server.args ?? [])],
        enabled: true,
        ...(environment ? { environment } : {}),
      };
    }
  }
  return { mcp, env };
}

/**
 * Codex `-c` CLI override args plus child-process env vars. Secret values are never placed in argv:
 * stdio env vars are forwarded by name via `env_vars`, and HTTP headers via synthetic `env_http_headers`.
 * `excludeEnv` lists every injected env name so callers can hide them from codex's shell tool.
 *
 * Limitation: `-c mcp_servers.<id>.*` overrides are merged key-by-key with a same-id entry from the user's
 * `~/.codex/config.toml`, so keys we do not set (e.g. extra args/env of the user's entry) stay in effect.
 */
export function toCodexMcpConfig(servers: ManagedMcpServers): {
  args: string[];
  env: Record<string, string>;
  excludeEnv: string[];
} {
  const args: string[] = [];
  const env: Record<string, string> = {};
  let hdrIdx = 0;
  const allocHeaderKey = (value: string): string => {
    let key = `TILLR_MCP_HDR_${hdrIdx++}`;
    while (key in env) key = `TILLR_MCP_HDR_${hdrIdx++}`;
    env[key] = value;
    return key;
  };
  for (const [id, server] of Object.entries(servers)) {
    if (!isInjectableId(id)) continue;
    if (server.type === 'http') {
      args.push('-c', `mcp_servers.${id}.url=${tomlString(server.url)}`);
      if (server.headers && Object.keys(server.headers).length > 0) {
        const pairs: string[] = [];
        for (const [name, value] of Object.entries(server.headers)) {
          if (!name || BAD_TEXT_RE.test(name) || BAD_TEXT_RE.test(value)) continue;
          const envKey = allocHeaderKey(value);
          pairs.push(`${tomlString(name)} = ${tomlString(envKey)}`);
        }
        if (pairs.length > 0) {
          args.push('-c', `mcp_servers.${id}.env_http_headers={ ${pairs.join(', ')} }`);
        }
      }
    } else {
      args.push('-c', `mcp_servers.${id}.command=${tomlString(server.command)}`);
      if (server.args && server.args.length > 0) {
        args.push('-c', `mcp_servers.${id}.args=${tomlStringArray(server.args)}`);
      }
      if (server.env && Object.keys(server.env).length > 0) {
        const keys: string[] = [];
        for (const [name, value] of Object.entries(server.env)) {
          if (!ENV_NAME_RE.test(name) || isDeniedCodexEnv(name) || BAD_TEXT_RE.test(value)) {
            continue;
          }
          // First server wins: a later server cannot override an already-injected value.
          if (name in env && env[name] !== value) {
            console.warn(`[tillr] Skipping conflicting MCP env var "${name}" for Codex server "${id}"`);
            continue;
          }
          env[name] = value;
          keys.push(name);
        }
        if (keys.length > 0) {
          args.push('-c', `mcp_servers.${id}.env_vars=${tomlStringArray(keys)}`);
        }
      }
    }
  }
  return { args, env, excludeEnv: Object.keys(env) };
}

/** Every server configured for an engine, disabled ones included. Never inject these directly. */
export function configuredManagedMcp(config: ManagedMcpConfig | undefined, agent: AgentType): ManagedMcpServers {
  return { ...(config?.common ?? {}), ...(config?.engines?.[agent] ?? {}) };
}

/** Enabled set for an engine, optionally filtered by the per-chat `enabledMcps` selection. */
export function resolveManagedMcp(
  config: ManagedMcpConfig | undefined,
  agent: AgentType,
  enabledMcps?: string[],
): ManagedMcpServers {
  const allowed = enabledMcps ? new Set(enabledMcps) : undefined;
  return Object.fromEntries(
    Object.entries(configuredManagedMcp(config, agent)).filter(
      ([id, server]) => server.enabled !== false && (!allowed || allowed.has(id)),
    ),
  );
}

export function disabledManagedMcpIds(config: ManagedMcpConfig | undefined, agent: AgentType): string[] {
  return Object.entries(configuredManagedMcp(config, agent))
    .filter(([, server]) => server.enabled === false)
    .map(([id]) => id);
}

/** Sets the global state of a common server, on its engine overrides too. */
export function setManagedMcpEnabled(config: ManagedMcpConfig, id: string, enabled: boolean): ManagedMcpConfig {
  const apply = (servers: ManagedMcpServers): ManagedMcpServers => {
    const server = servers[id];
    if (!server) return servers;
    const { enabled: _previous, ...rest } = server;
    return { ...servers, [id]: enabled ? rest : { ...rest, enabled: false } };
  };
  return {
    ...(config.common ? { common: apply(config.common) } : {}),
    ...(config.engines
      ? { engines: Object.fromEntries(Object.entries(config.engines).map(([agent, s]) => [agent, apply(s ?? {})])) }
      : {}),
  };
}

/**
 * Server ids in codex's own config (user and project). `enabled=false` can only be passed for these:
 * codex rejects an entry that has no transport.
 */
export function codexNativeMcpIds(codexHome: string, cwd?: string): Set<string> {
  const ids = new Set<string>();
  const files = [path.join(codexHome, 'config.toml'), ...(cwd ? [path.join(cwd, '.codex', 'config.toml')] : [])];
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let inServers = false;
    for (const line of text.split(/\r?\n/)) {
      const table = /^\s*\[+([^\]]*)\]/.exec(line);
      if (table) inServers = table[1]!.trim() === 'mcp_servers';
      const m =
        /^\s*\[\s*mcp_servers\s*\.\s*["']?([A-Za-z0-9_-]+)["']?\s*[.\]]/.exec(line) ??
        /^\s*mcp_servers\s*\.\s*["']?([A-Za-z0-9_-]+)["']?\s*[.=]/.exec(line) ??
        (inServers && !table ? /^\s*["']?([A-Za-z0-9_-]+)["']?\s*[.=]/.exec(line) : null);
      if (m) ids.add(m[1]!);
    }
  }
  return ids;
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
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      return { ok: false, error: `${label}.${id}.enabled must be a boolean` };
    }
    const autoAllow = entry.autoAllow === true ? { autoAllow: true } : {};
    // Same scope first, then other scopes, so moving a server keeps its stored secrets.
    const prev = previous.map((scope) => scope[id]).find((entry) => entry !== undefined);
    // Older clients drop the field: keep the stored state then.
    const off = entry.enabled === undefined ? prev?.enabled === false : entry.enabled === false;
    const disabled = off ? { enabled: false } : {};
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
      out[id] = { type: 'http', url: finalUrl, ...(resolved.value ? { headers: resolved.value } : {}), ...autoAllow, ...disabled };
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
        ...disabled,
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
