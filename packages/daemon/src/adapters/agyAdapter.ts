import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class AgyAdapter implements AgentAdapter {
  readonly agent = 'agy' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
  ) {}

  buildArgs(opts: SpawnOptions): string[] {
    const args = [
      '--sandbox',
      '--dangerously-skip-permissions',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print=',
    ];
    if (opts.conversationId) {
      args.push('--conversation', opts.conversationId);
    }
    if (opts.model) {
      args.push('--model', opts.model);
    }
    if (opts.effort) {
      args.push('--effort', opts.effort);
    }
    if (opts.disableSkills || opts.safeMode) {
      args.push('--disable-slash-commands');
    }
    // Note: `agy --settings` only accepts settings.json keys and rejects `mcpServers`
    // ("--settings: unknown setting \"mcpServers\""). AGY MCP servers are managed
    // globally via mcp_config.json / `agy mcp`, not per-session CLI flags.
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnStreamJsonProcess(
      opts.binary ?? 'agy',
      this.buildArgs(opts),
      opts.cwd,
      'agy',
      this.getEnv,
    );
  }
}
