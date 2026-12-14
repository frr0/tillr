import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class ClaudeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;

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
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnStreamJsonProcess(opts.binary ?? 'claude', this.buildArgs(opts), opts.cwd, 'claude');
  }
}
