import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { toClaudeMcpEntry, type ManagedMcpServers } from '../managedMcp.js';

export function tillrMcpConfigPath(sessionId: string): string {
  return path.join(os.tmpdir(), 'tillr-mcp', `tillr-${sessionId}.json`);
}

/** Writes the per-session Claude `--mcp-config` file (0600, it contains the bearer token). */
export function writeTillrMcpConfig(sessionId: string, url: string, token: string, managed?: ManagedMcpServers): string {
  const file = tillrMcpConfigPath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = {
    mcpServers: {
      ...Object.fromEntries(Object.entries(managed ?? {}).map(([id, server]) => [id, toClaudeMcpEntry(server)])),
      tillr: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } },
    },
  };
  fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function removeTillrMcpConfig(sessionId: string): void {
  fs.rmSync(tillrMcpConfigPath(sessionId), { force: true });
}
