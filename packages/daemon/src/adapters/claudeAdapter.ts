import {
  buildClaudeSessionSettings,
  CLAUDE_AI_CONNECTORS_ID,
  writeSessionMcpOverride,
} from '../extensions.js';
import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class ClaudeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
  ) {}

  buildArgs(opts: SpawnOptions): string[] {
    const args = [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-mode',
      opts.permissionMode ?? 'auto',
    ];
    if (opts.conversationId) {
      args.push('--resume', opts.conversationId);
    }
    if (opts.model) {
      args.push('--model', opts.model);
    }
    if (opts.effort) {
      args.push('--effort', opts.effort);
    }
    if (opts.chrome) {
      // Print mode ignores the "enabled by default" Chrome setting, so the flag is required.
      args.push('--chrome');
    }
    if (opts.safeMode) {
      args.push('--safe-mode');
    } else {
      if (opts.disableSkills) {
        args.push('--disable-slash-commands');
      }
      args.push('--settings', buildClaudeSessionSettings(opts.enabledMcps));
      if (opts.enabledMcps && !opts.enabledMcps.includes(CLAUDE_AI_CONNECTORS_ID)) {
        args.push('--strict-mcp-config');
        if (opts.enabledMcps.length > 0) {
          const overridePath = writeSessionMcpOverride('claude', opts.enabledMcps);
          if (overridePath) {
            args.push('--mcp-config', overridePath);
          }
        }
      }
    }
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnStreamJsonProcess(
      opts.binary ?? 'claude',
      this.buildArgs(opts),
      opts.cwd,
      'claude',
      this.getEnv,
    );
  }
}
