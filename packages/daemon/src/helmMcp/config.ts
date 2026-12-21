import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function helmMcpConfigPath(sessionId: string): string {
  return path.join(os.tmpdir(), 'shellgui-mcp', `helm-${sessionId}.json`);
}

/** Writes the per-session Claude `--mcp-config` file (0600, it contains the bearer token). */
export function writeHelmMcpConfig(sessionId: string, url: string, token: string): string {
  const file = helmMcpConfigPath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = {
    mcpServers: { helm: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } },
  };
  fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function removeHelmMcpConfig(sessionId: string): void {
  fs.rmSync(helmMcpConfigPath(sessionId), { force: true });
}
