import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class AgyAdapter implements AgentAdapter {
  readonly agent = 'agy' as const;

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
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    return spawnStreamJsonProcess(opts.binary ?? 'agy', this.buildArgs(opts), opts.cwd, 'agy');
  }
}
