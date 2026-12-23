import type { AgentType, ManagedMcpConfig, ManagedMcpServer, ManagedMcpServers } from '@tillr/shared';

export type McpScope = 'common' | AgentType;

export interface McpEntry {
  scope: McpScope;
  id: string;
  server: ManagedMcpServer;
}

export interface McpLocation {
  scope: McpScope;
  id: string;
}

function scopeMap(cfg: ManagedMcpConfig, scope: McpScope): ManagedMcpServers | undefined {
  return scope === 'common' ? cfg.common : cfg.engines?.[scope];
}

/** All servers of a scope as a flat, id-sorted list. */
export function entriesForScope(cfg: ManagedMcpConfig | null, scope: McpScope): McpEntry[] {
  if (!cfg) return [];
  return Object.entries(scopeMap(cfg, scope) ?? {})
    .map(([id, server]) => ({ scope, id, server }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function countServers(cfg: ManagedMcpConfig | null): number {
  if (!cfg) return 0;
  let n = Object.keys(cfg.common ?? {}).length;
  for (const m of Object.values(cfg.engines ?? {})) n += Object.keys(m ?? {}).length;
  return n;
}

function cloneConfig(cfg: ManagedMcpConfig): ManagedMcpConfig {
  return JSON.parse(JSON.stringify(cfg)) as ManagedMcpConfig;
}

function prune(cfg: ManagedMcpConfig): ManagedMcpConfig {
  if (cfg.common && Object.keys(cfg.common).length === 0) delete cfg.common;
  if (cfg.engines) {
    for (const [k, m] of Object.entries(cfg.engines)) {
      if (!m || Object.keys(m).length === 0) delete cfg.engines[k as AgentType];
    }
    if (Object.keys(cfg.engines).length === 0) delete cfg.engines;
  }
  return cfg;
}

function removeAt(cfg: ManagedMcpConfig, loc: McpLocation): void {
  const m = scopeMap(cfg, loc.scope);
  if (m) delete m[loc.id];
}

/** Returns a new config with the server removed. */
export function applyDelete(cfg: ManagedMcpConfig, loc: McpLocation): ManagedMcpConfig {
  const next = cloneConfig(cfg);
  removeAt(next, loc);
  return prune(next);
}

/**
 * Returns a new config with `server` stored at `target`. When `original` is given the
 * server is first removed from there, so changing the scope moves it.
 */
export function applyUpsert(
  cfg: ManagedMcpConfig,
  original: McpLocation | null,
  target: McpLocation,
  server: ManagedMcpServer,
): ManagedMcpConfig {
  const next = cloneConfig(cfg);
  if (original) removeAt(next, original);
  if (target.scope === 'common') {
    next.common = { ...(next.common ?? {}), [target.id]: server };
  } else {
    next.engines = {
      ...(next.engines ?? {}),
      [target.scope]: { ...(next.engines?.[target.scope] ?? {}), [target.id]: server },
    };
  }
  return prune(next);
}
