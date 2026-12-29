import { spawnCommand, type SpawnCommandFn } from '../platform/spawnCommand.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tillrEnv } from '../legacy.js';
import { spawnAcpProcess } from './acpProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

/** Env override (`GROK_BIN`), then `grok` on PATH, then the default install dir (`~/.grok/bin`). */
export function resolveGrokBinary(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const fromEnv = (env.GROK_BIN ?? (env === process.env ? tillrEnv('GROK_BIN') : undefined))?.trim();
  if (fromEnv) return fromEnv;
  const binName = process.platform === 'win32' ? 'grok.exe' : 'grok';
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, binName))) return 'grok';
  }
  const installed = path.join(homeDir, '.grok', 'bin', binName);
  return exists(installed) ? installed : 'grok';
}

/** Grok Build CLI by xAI over ACP (`grok agent stdio`, newline-delimited JSON-RPC on stdio). */
export class GrokAdapter implements AgentAdapter {
  readonly agent = 'grok' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    private readonly spawnChild: SpawnCommandFn = spawnCommand,
  ) {}

  buildArgs(_opts: SpawnOptions): string[] {
    return ['agent', 'stdio'];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnAcpProcess(
      opts.binary ?? resolveGrokBinary(this.getEnv()),
      opts,
      this.buildArgs(opts),
      this.getEnv,
      this.spawnChild,
      {
        label: 'Grok',
        toolIdPrefix: 'grok-acp-tool-',
        cannotDisableSkills: true,
        applyEffort: true,
        effortConfigId: ['reasoning_effort', 'effort', 'thinking', 'thought_level'],
        effortValues: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        autoModeValue: ['yolo', 'auto'],
        // Match the MCP tool naming convention used for tillr browser approvals.
        browserToolTitlePrefix: 'mcp__tillr__',
      },
    );
  }
}
