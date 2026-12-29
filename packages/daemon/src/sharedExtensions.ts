/** Items shared by every engine: common tillr MCP servers and the skills of `~/.agents/skills`. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MANAGED_MCP_ENGINES,
  type AgentType,
  type ManagedMcpServer,
  type SharedExtensionEngineState,
  type SharedExtensionItem,
} from '@tillr/shared';
import { AGENT_TYPES } from './agents.js';
import { listAgyMcpsSync } from './extensions.js';
import { codexNativeMcpIds, configuredManagedMcp, maskUrl, type ManagedMcpConfig } from './managedMcp.js';
import { SHARED_SKILLS_ORIGIN, sharedSkillState, skillSnapshot, truncateSummary } from './sharedSkills.js';

/** Note: tokens embedded in a URL path or in stdio args are not masked (use headers/env/query). */
export function managedSummary(server: ManagedMcpServer): string {
  return server.type === 'http' ? maskUrl(server.url) : [server.command, ...(server.args ?? [])].join(' ');
}

function jsonServerIds(file: string): string[] {
  try {
    const servers = (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: unknown }).mcpServers;
    return servers && typeof servers === 'object' ? Object.keys(servers) : [];
  } catch {
    return [];
  }
}

/** Parses enabled `[mcp_servers.<name>]` table headers from a TOML config file. */
export function tomlMcpServerIds(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const servers = new Set<string>();
  const disabled = new Set<string>();
  let currentServer: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = /^\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
    if (header) {
      const m = /^mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*$/.exec(header[1]!.trim());
      currentServer = m ? (m[1] ?? m[2] ?? m[3]!) : null;
      if (currentServer) servers.add(currentServer);
      continue;
    }
    if (/^\[\[/.test(trimmed)) {
      currentServer = null;
      continue;
    }
    if (currentServer) {
      if (/^enabled\s*=\s*false\s*(?:#.*)?$/i.test(trimmed)) disabled.add(currentServer);
      else if (/^enabled\s*=\s*true\s*(?:#.*)?$/i.test(trimmed)) disabled.delete(currentServer);
    }
  }
  return [...servers].filter((id) => !disabled.has(id));
}

/**
 * True when an engine loads its own server with this id and tillr cannot switch it off per session.
 * claude runs in replace mode, opencode gets a deny rule, codex `enabled=false`, native has no own servers.
 */
export function stillLoadsNativeMcp(agent: AgentType, id: string, homeDir: string = os.homedir()): boolean {
  if (agent === 'agy') return listAgyMcpsSync(homeDir).some((m) => m.id === id && m.enabled);
  if (agent === 'copilot') return jsonServerIds(path.join(homeDir, '.copilot', 'mcp-config.json')).includes(id);
  if (agent === 'kimi') return jsonServerIds(path.join(homeDir, '.kimi-code', 'mcp.json')).includes(id);
  if (agent === 'grok') return tomlMcpServerIds(path.join(homeDir, '.grok', 'config.toml')).includes(id);
  return false;
}

export const stillLoadsMcpReason = (agent: AgentType) =>
  `Turned off, but ${agent} still loads its own server with this id: tillr has no switch for it.`;

function mcpState(config: ManagedMcpConfig | undefined, agent: AgentType, id: string, homeDir: string): SharedExtensionEngineState {
  if (!MANAGED_MCP_ENGINES.includes(agent)) return { active: false, reason: `tillr cannot add MCP servers to ${agent}.` };
  const server = configuredManagedMcp(config, agent)[id];
  const on = server !== undefined && server.enabled !== false;
  const common = config?.common?.[id];
  const override = config?.engines?.[agent]?.[id] !== undefined && on !== (common?.enabled !== false);
  if (on) return { active: true, ...(override ? { reason: `Still on for ${agent} by its engine override.` } : {}) };
  const off = override ? `Turned off for ${agent} by its engine override` : 'Turned off';
  if (stillLoadsNativeMcp(agent, id, homeDir)) {
    return {
      active: true,
      reason: override
        ? `${off}, but ${agent} still loads its own server with this id: tillr has no switch for it.`
        : stillLoadsMcpReason(agent),
    };
  }
  // codex can only switch off the servers found in its config files.
  const native = agent === 'codex' && codexNativeMcpIds(path.join(homeDir, '.codex')).has(id);
  return { active: false, reason: native ? `${off}, including the codex server with this id.` : `${off}.` };
}

function engineStates(state: (agent: AgentType) => SharedExtensionEngineState): SharedExtensionItem['engines'] {
  return Object.fromEntries(AGENT_TYPES.map((agent) => [agent, state(agent)])) as SharedExtensionItem['engines'];
}

export function listSharedExtensionItems(
  config: ManagedMcpConfig | undefined,
  disabledSkills: readonly string[] = [],
  homeDir: string = os.homedir(),
): SharedExtensionItem[] {
  const mcps: SharedExtensionItem[] = Object.entries(config?.common ?? {}).map(([id, server]) => ({
    kind: 'mcp',
    id,
    name: id,
    summary: managedSummary(server),
    enabled: server.enabled !== false,
    origin: 'tillr',
    engines: engineStates((agent) => mcpState(config, agent, id, homeDir)),
  }));
  const snapshot = skillSnapshot(homeDir);
  const skills: SharedExtensionItem[] = snapshot.skills().map((skill) => {
    const disabled = disabledSkills.includes(skill.name);
    return {
      kind: 'skill',
      id: skill.name,
      name: skill.name,
      ...(skill.description ? { summary: truncateSummary(skill.description) } : {}),
      enabled: !disabled,
      origin: SHARED_SKILLS_ORIGIN,
      engines: engineStates((agent) => sharedSkillState(agent, skill, disabled, snapshot)),
    };
  });
  return [...mcps, ...skills].sort((a, b) => a.name.localeCompare(b.name));
}
