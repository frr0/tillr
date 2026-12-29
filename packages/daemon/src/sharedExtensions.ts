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

/** Parses enabled `[mcp_servers.<name>]` tables, subtables, dotted keys, and inline entries from a TOML config file. */
export function tomlMcpServerIds(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const servers = new Set<string>();
  const disabled = new Set<string>();
  const applyInlineEnabled = (id: string, rhs: string) => {
    const enabledMatch = /[{,]\s*enabled\s*=\s*(false|true)\s*(?:[,}]|$)/i.exec(rhs);
    if (!enabledMatch) return;
    if (enabledMatch[1]!.toLowerCase() === 'false') disabled.add(id);
    else disabled.delete(id);
  };
  let currentServer: string | null = null;
  let inMcpServersTable = false;
  let atRoot = true;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = /^\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
    if (header) {
      atRoot = false;
      const body = header[1]!.trim();
      if (body === 'mcp_servers') {
        inMcpServersTable = true;
        currentServer = null;
        continue;
      }
      inMcpServersTable = false;
      const m = /^mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(\s*\..+)?\s*$/.exec(body);
      if (m) {
        const id = m[1] ?? m[2] ?? m[3]!;
        servers.add(id);
        currentServer = m[4] ? null : id;
      } else {
        currentServer = null;
      }
      continue;
    }
    if (/^\[\[/.test(trimmed)) {
      atRoot = false;
      inMcpServersTable = false;
      currentServer = null;
      continue;
    }
    if (currentServer) {
      if (/^enabled\s*=\s*false\s*(?:#.*)?$/i.test(trimmed)) disabled.add(currentServer);
      else if (/^enabled\s*=\s*true\s*(?:#.*)?$/i.test(trimmed)) disabled.delete(currentServer);
      continue;
    }
    if (atRoot) {
      const dotted = /^mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\s*\.\s*([A-Za-z0-9_-]+))?\s*=\s*(.+)$/.exec(
        trimmed,
      );
      if (dotted) {
        const id = dotted[1] ?? dotted[2] ?? dotted[3]!;
        servers.add(id);
        const subkey = dotted[4];
        const rhs = dotted[5]!.trim();
        if (!subkey) applyInlineEnabled(id, rhs);
        else if (subkey === 'enabled') {
          if (/^false\s*(?:#.*)?$/i.test(rhs)) disabled.add(id);
          else if (/^true\s*(?:#.*)?$/i.test(rhs)) disabled.delete(id);
        }
      }
      continue;
    }
    if (inMcpServersTable) {
      const inline = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\s*\.\s*([A-Za-z0-9_-]+))?\s*=\s*(.+)$/.exec(trimmed);
      if (inline) {
        const id = inline[1] ?? inline[2] ?? inline[3]!;
        servers.add(id);
        const subkey = inline[4];
        const rhs = inline[5]!.trim();
        if (!subkey) applyInlineEnabled(id, rhs);
        else if (subkey === 'enabled') {
          if (/^false\s*(?:#.*)?$/i.test(rhs)) disabled.add(id);
          else if (/^true\s*(?:#.*)?$/i.test(rhs)) disabled.delete(id);
        }
      }
    }
  }
  return [...servers].filter((id) => !disabled.has(id));
}

/** Parses a TOML string literal value (double- or single-quoted), ignoring trailing `#` comments. */
function parseTomlStringValue(rhs: string): string | undefined {
  const dq = /^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/.exec(rhs);
  if (dq) return dq[1]!.replace(/\\(["\\])/g, '$1');
  const sq = /^'([^']*)'\s*(?:#.*)?$/.exec(rhs);
  if (sq) return sq[1];
  return undefined;
}

/** Parses a single-line TOML string array like `["-y", "pkg"]`, ignoring trailing `#` comments. */
function parseTomlStringArray(rhs: string): string[] | undefined {
  const m = /^\[(.*)\]\s*(?:#.*)?$/.exec(rhs);
  if (!m) return undefined;
  const body = m[1]!.trim();
  if (!body) return [];
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    out.push(match[1] !== undefined ? match[1].replace(/\\(["\\])/g, '$1') : match[2]!);
  }
  return out;
}

export interface VibeMcpServerEntry {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
}

/** Parses `[[mcp_servers]]` array-of-tables entries from a Mistral Vibe `config.toml` file. */
export function parseTomlMcpServerArray(file: string): VibeMcpServerEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const entries: VibeMcpServerEntry[] = [];
  let current: { name?: string; command?: string; args?: string[]; url?: string; enabled: boolean } | null = null;
  let inNested = false;
  const flush = () => {
    if (current?.name) {
      entries.push({
        name: current.name,
        ...(current.command !== undefined ? { command: current.command } : {}),
        ...(current.args !== undefined ? { args: current.args } : {}),
        ...(current.url !== undefined ? { url: current.url } : {}),
        enabled: current.enabled,
      });
    }
    current = null;
    inNested = false;
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const arrayHeader = /^\[\[([^\[\]]+)\]\]\s*(?:#.*)?$/.exec(trimmed);
    if (arrayHeader) {
      const body = arrayHeader[1]!.trim();
      if (body === 'mcp_servers') {
        flush();
        current = { enabled: true };
        inNested = false;
      } else if (current && /^mcp_servers\s*\./.test(body)) {
        // Nested array-of-tables belonging to the current [[mcp_servers]] entry.
        inNested = true;
      } else {
        flush();
      }
      continue;
    }
    const tableHeader = /^\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
    if (tableHeader) {
      const body = tableHeader[1]!.trim();
      if (current && /^mcp_servers\s*\./.test(body)) {
        // Nested table like [mcp_servers.env] or [mcp_servers.auth].
        inNested = true;
      } else {
        flush();
      }
      continue;
    }
    if (!current || inNested) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!;
    const rhs = kv[2]!.trim();
    if (key === 'name') {
      const val = parseTomlStringValue(rhs);
      if (val) current.name = val;
    } else if (key === 'command') {
      const val = parseTomlStringValue(rhs);
      if (val) current.command = val;
    } else if (key === 'args') {
      const val = parseTomlStringArray(rhs);
      if (val) current.args = val;
    } else if (key === 'url') {
      const val = parseTomlStringValue(rhs);
      if (val) current.url = val;
    } else if (key === 'enabled') {
      if (/^false\s*(?:#.*)?$/i.test(rhs)) current.enabled = false;
      else if (/^true\s*(?:#.*)?$/i.test(rhs)) current.enabled = true;
    }
  }
  flush();
  return entries;
}

/** Returns enabled server names from TOML `[[mcp_servers]]` array-of-tables entries. */
export function tomlMcpServerArrayIds(file: string): string[] {
  const ids = new Set<string>();
  for (const entry of parseTomlMcpServerArray(file)) {
    if (entry.enabled) ids.add(entry.name);
    else ids.delete(entry.name);
  }
  return [...ids];
}

/**
 * True when an engine loads its own server with this id and tillr cannot switch it off per session.
 * claude runs in replace mode, opencode gets a deny rule, codex `enabled=false`, native has no own servers.
 */
export function stillLoadsNativeMcp(
  agent: AgentType,
  id: string,
  homeDir: string = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (agent === 'agy') return listAgyMcpsSync(homeDir).some((m) => m.id === id && m.enabled);
  if (agent === 'copilot') return jsonServerIds(path.join(homeDir, '.copilot', 'mcp-config.json')).includes(id);
  if (agent === 'kimi') return jsonServerIds(path.join(homeDir, '.kimi-code', 'mcp.json')).includes(id);
  if (agent === 'grok') return tomlMcpServerIds(path.join(homeDir, '.grok', 'config.toml')).includes(id);
  if (agent === 'mistral') {
    const vibeHome = env.VIBE_HOME?.trim() || path.join(homeDir, '.vibe');
    return tomlMcpServerArrayIds(path.join(vibeHome, 'config.toml')).includes(id);
  }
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
