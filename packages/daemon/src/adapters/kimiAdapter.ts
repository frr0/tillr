import { spawnCommand, type SpawnCommandFn } from '../platform/spawnCommand.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tillrEnv } from '../legacy.js';
import { spawnAcpProcess } from './acpProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

/** Env override, then `kimi` on PATH, then the default install dir (`~/.kimi-code/bin`). */
export function resolveKimiBinary(
  pathEnv: string | undefined = process.env.PATH,
  homeDir: string = os.homedir(),
  exists: (file: string) => boolean = fs.existsSync,
): string {
  const fromEnv = (tillrEnv('KIMI_BIN') ?? process.env.KIMI_BIN)?.trim();
  if (fromEnv) return fromEnv;
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, 'kimi'))) return 'kimi';
  }
  const installed = path.join(homeDir, '.kimi-code', 'bin', process.platform === 'win32' ? 'kimi.exe' : 'kimi');
  return exists(installed) ? installed : 'kimi';
}

/** Kimi Code CLI over ACP (`kimi acp`, newline-delimited JSON-RPC on stdio). */
export class KimiAdapter implements AgentAdapter {
  readonly agent = 'kimi' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    private readonly spawnChild: SpawnCommandFn = spawnCommand,
  ) {}

  buildArgs(_opts: SpawnOptions): string[] {
    return ['acp'];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnAcpProcess(
      opts.binary ?? resolveKimiBinary(),
      opts,
      this.buildArgs(opts),
      this.getEnv,
      this.spawnChild,
      {
        label: 'Kimi',
        toolIdPrefix: 'kimi-acp-tool-',
        cannotDisableSkills: true,
        applyEffort: true,
        effortConfigId: 'thinking',
        effortValues: { low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' },
        autoModeValue: 'yolo',
        // Kimi titles an approval with the registered tool name, `mcp__<server>__<tool>`.
        browserToolTitlePrefix: 'mcp__tillr__',
      },
    );
  }
}
