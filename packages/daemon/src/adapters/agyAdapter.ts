import { spawn } from 'node:child_process';
import { ensureAgyHooks } from '../extensions.js';
import { spawnAcpProcess } from './acpProcess.js';
import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class AgyAdapter implements AgentAdapter {
  readonly agent = 'agy' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    private readonly spawnChild: typeof spawn = spawn,
    private readonly ensureHooks: () => void = () => {
      if (
        process.env.VITEST !== 'true' &&
        process.env.NODE_ENV !== 'test' &&
        process.env.TILLR_SKIP_AGY_HOOK_INSTALL !== '1'
      ) {
        ensureAgyHooks();
      }
    },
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
    if (opts.permissionPolicy?.preset === 'strict' || opts.permissionMode === 'plan') {
      args.push('--mode', 'plan');
    }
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
    // `--print` rejects per-session MCP settings; helm-backed sessions use the ACP path below.
    return args;
  }

  /** With a policy, agy must keep prompting so `session/request_permission` reaches the engine. */
  static acpArgs(opts: SpawnOptions): string[] {
    return opts.permissionPolicy
      ? ['acp', '--sandbox']
      : ['acp', '--sandbox', '--dangerously-skip-permissions'];
  }

  spawn(opts: SpawnOptions): AgentProcess {
    if (opts.tillrMcp) {
      if (opts.tillrMcp.hookUrl) {
        try {
          this.ensureHooks();
        } catch (err) {
          console.warn('[tillr] failed to install agy PreToolUse hook:', (err as Error).message);
        }
      }
      // ACP is the only supported per-session MCP injection path; --print stays unchanged otherwise.
      // `agy acp --help` exposes sandbox and permission flags, but no model/effort flags. Slash-command
      // disabling is also unavailable in ACP, so model and effort are set through ACP session options.
      return spawnAcpProcess(
        opts.binary ?? 'agy',
        opts,
        AgyAdapter.acpArgs(opts),
        this.getEnv,
        this.spawnChild,
      );
    }
    if (opts.managedMcp) {
      console.warn('[tillr] tillr-managed MCP servers skipped for agy --print: no per-session injection path');
    }
    return spawnStreamJsonProcess(
      opts.binary ?? 'agy',
      this.buildArgs(opts),
      opts.cwd,
      'agy',
      this.getEnv,
    );
  }
}
