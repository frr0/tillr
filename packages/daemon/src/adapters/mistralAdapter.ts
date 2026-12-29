import { spawnCommand, type SpawnCommandFn } from '../platform/spawnCommand.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tillrEnv } from '../legacy.js';
import { spawnAcpProcess } from './acpProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

/**
 * Env override (`TILLR_VIBE_ACP_BIN` / legacy `HELM_VIBE_ACP_BIN`, then `VIBE_ACP_BIN`),
 * then `vibe-acp` on PATH, then `~/.local/bin/vibe-acp`.
 */
export function resolveMistralBinary(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const fromEnv = (tillrEnv('VIBE_ACP_BIN', env) ?? env.VIBE_ACP_BIN)?.trim();
  if (fromEnv) return fromEnv;
  const binName = process.platform === 'win32' ? 'vibe-acp.exe' : 'vibe-acp';
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, binName))) return 'vibe-acp';
  }
  const installed = path.join(homeDir, '.local', 'bin', binName);
  return exists(installed) ? installed : 'vibe-acp';
}

/** Mistral Vibe CLI over ACP (`vibe-acp`, newline-delimited JSON-RPC on stdio). */
export class MistralAdapter implements AgentAdapter {
  readonly agent = 'mistral' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    private readonly spawnChild: SpawnCommandFn = spawnCommand,
  ) {}

  buildArgs(_opts: SpawnOptions): string[] {
    return [];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    const env = this.getEnv();
    return spawnAcpProcess(
      opts.binary ?? resolveMistralBinary(env, env.HOME || os.homedir()),
      opts,
      this.buildArgs(opts),
      this.getEnv,
      this.spawnChild,
      {
        label: 'Mistral',
        toolIdPrefix: 'mistral-acp-tool-',
        cannotDisableSkills: true,
        applyEffort: true,
        setModelViaConfigOption: true,
        effortConfigId: ['thinking', 'thought_level', 'reasoning_effort', 'effort'],
        effortValues: {
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: ['xhigh', 'high'],
          max: ['max', 'xhigh', 'high'],
        },
        autoModeValue: ['auto-approve', 'yolo', 'auto'],
        planModeValue: ['plan', 'read-only', 'readonly'],
      },
    );
  }
}
