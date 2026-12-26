import { spawnCommand, type SpawnCommandFn } from '../platform/spawnCommand.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tillrEnv } from '../legacy.js';
import { spawnAcpProcess } from './acpProcess.js';
import { BROWSER_TOOL_NAMES } from '../tillrMcp/browserTools.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

/** Env override, then `copilot` on PATH, then the default user install dir. */
export function resolveCopilotBinary(
  pathEnv: string | undefined = process.env.PATH,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const fromEnv = tillrEnv('COPILOT_BIN')?.trim();
  if (fromEnv) return fromEnv;
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, 'copilot'))) return 'copilot';
  }
  const installed = path.join(homeDir, '.local', 'bin', 'copilot');
  return exists(installed) ? installed : 'copilot';
}

/** GitHub Copilot CLI over ACP (`copilot --acp`, newline-delimited JSON-RPC on stdio). */
export class CopilotAdapter implements AgentAdapter {
  readonly agent = 'copilot' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    private readonly spawnChild: SpawnCommandFn = spawnCommand,
  ) {}

  /** With a policy, copilot must keep asking so `session/request_permission` reaches the engine. */
  static acpArgs(opts: SpawnOptions): string[] {
    // The extension asks the user for consent: allow exactly these tools, matched by copilot on the server
    // name. Skipped when a managed server reuses the name.
    const browser = opts.tillrMcp?.browserTools && !opts.managedMcp?.tillr
      ? BROWSER_TOOL_NAMES.map((name) => `--allow-tool=tillr(${name})`)
      : [];
    const skills = opts.disableSkills || opts.safeMode ? ['--excluded-tools=skill'] : [];
    return opts.permissionPolicy ? ['--acp', ...browser, ...skills] : ['--acp', '--allow-all', ...skills];
  }

  buildArgs(opts: SpawnOptions): string[] {
    return CopilotAdapter.acpArgs(opts);
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnAcpProcess(
      opts.binary ?? resolveCopilotBinary(),
      opts,
      CopilotAdapter.acpArgs(opts),
      this.getEnv,
      this.spawnChild,
      { label: 'copilot', toolIdPrefix: 'copilot-acp-tool-', applyEffort: false },
    );
  }
}
