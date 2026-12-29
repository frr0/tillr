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
  const fromEnv = (tillrEnv('GROK_BIN', env) ?? env.GROK_BIN)?.trim();
  if (fromEnv) return fromEnv;
  const binName = process.platform === 'win32' ? 'grok.exe' : 'grok';
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, binName))) return 'grok';
  }
  const installed = path.join(homeDir, '.grok', 'bin', binName);
  return exists(installed) ? installed : 'grok';
}

/** Picks an advertised ACP auth method, preferring API key when `XAI_API_KEY` is set. */
export function pickGrokAuthMethod(
  methods: ReadonlyArray<{ id: string }>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (methods.length === 0) return undefined;
  if (env.XAI_API_KEY?.trim()) {
    const apiKey = methods.find((m) => /api[_-]?key/i.test(m.id));
    if (apiKey) return apiKey.id;
  }
  const cached = methods.find((m) => /cached|token|oauth|session/i.test(m.id));
  return cached?.id ?? methods[0]?.id;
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
        effortValues: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: ['max', 'xhigh'] },
        autoModeValue: ['yolo', 'auto'],
        planModeValue: ['plan', 'read-only', 'readonly'],
        pickAuthMethod: pickGrokAuthMethod,
      },
    );
  }
}
