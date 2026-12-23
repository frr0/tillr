import {
  buildClaudeHooksOnlySettings,
  buildClaudeSessionSettings,
  CLAUDE_AI_CONNECTORS_ID,
  writeSessionMcpOverride,
} from '../extensions.js';
import { helmMcpConfigPath, writeHelmMcpConfig } from '../helmMcp/config.js';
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
    const permissionMode = opts.permissionMode === 'bypassPermissions'
      ? 'bypassPermissions'
      : opts.permissionMode === 'plan'
        ? 'plan'
        : opts.permissionMode === 'acceptEdits'
          ? 'acceptEdits'
          : 'default';
    // Managed servers ride in the helm config file, so they need a helm registration and no safe mode.
    const managed = opts.helmMcp && !opts.safeMode ? opts.managedMcp : undefined;
    if (opts.managedMcp && !managed) {
      console.warn('[tillr] tillr-managed MCP servers skipped for claude: no helm MCP session or safe mode is on');
    }
    const args = [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--permission-mode',
      permissionMode,
    ];
    if (opts.conversationId) {
      args.push('--resume', opts.conversationId);
      if (opts.resumeAtMessageId) args.push('--resume-session-at', opts.resumeAtMessageId);
      if (opts.forkSession) args.push('--fork-session');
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
      if (opts.helmMcp?.hookUrl) {
        args.push('--settings', buildClaudeHooksOnlySettings(opts.helmMcp.hookUrl));
      }
    } else {
      if (opts.disableSkills) {
        args.push('--disable-slash-commands');
      }
      args.push('--settings', buildClaudeSessionSettings(opts.enabledMcps, undefined, opts.helmMcp?.hookUrl));
      if (managed) {
        // Replace mode: the user's MCP config is ignored; managed servers live in the helm config file.
        args.push('--strict-mcp-config');
      } else if (opts.enabledMcps && !opts.enabledMcps.includes(CLAUDE_AI_CONNECTORS_ID)) {
        args.push('--strict-mcp-config');
        if (opts.enabledMcps.length > 0) {
          const overridePath = writeSessionMcpOverride('claude', opts.enabledMcps);
          if (overridePath) {
            args.push('--mcp-config', overridePath);
          }
        }
      }
    }
    if (opts.helmMcp) {
      // Injected regardless of safeMode/enabledMcps; keep Claude on tillr's approval tool.
      args.push('--mcp-config', helmMcpConfigPath(opts.helmMcp.sessionId));
      args.push('--allowedTools', 'mcp__tillr');
      // autoAllow is enforced by the tillr policy via mcp__tillr__approve, so tillr deny rules still win.
      args.push('--permission-prompt-tool', 'mcp__tillr__approve');
    }
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    if (opts.helmMcp) {
      writeHelmMcpConfig(opts.helmMcp.sessionId, opts.helmMcp.url, opts.helmMcp.token, !opts.safeMode ? opts.managedMcp : undefined);
    }
    return spawnStreamJsonProcess(
      opts.binary ?? 'claude',
      this.buildArgs(opts),
      opts.cwd,
      'claude',
      () => ({
        ...this.getEnv(),
        ...(opts.helmMcp ? { TILLR_HOOK_TOKEN: opts.helmMcp.token } : {}),
      }),
    );
  }
}
