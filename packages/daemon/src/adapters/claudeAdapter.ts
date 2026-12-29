import {
  buildClaudeHooksOnlySettings,
  buildClaudeSessionSettings,
  CLAUDE_AI_CONNECTORS_ID,
  writeSessionMcpOverride,
} from '../extensions.js';
import { claudeDefaultModel } from '../modelReset.js';
import { claudeChatSkillKeys, claudeSkillKeysOff, linkClaudeSkills } from '../sharedSkills.js';
import { tillrMcpConfigPath, writeTillrMcpConfig } from '../tillrMcp/config.js';
import { spawnStreamJsonProcess } from './streamJsonProcess.js';
import type { AgentAdapter, AgentProcess, SpawnOptions } from './types.js';

export class ClaudeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;

  constructor(
    private readonly getEnv: () => Record<string, string | undefined> = () => ({
      ...process.env,
      FORCE_COLOR: '0',
    }),
    /** Home holding the shared skills and `.claude/skills`; defaults to the user's. */
    private readonly homeDir?: string,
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
    const managed = opts.tillrMcp && !opts.safeMode ? opts.managedMcp : undefined;
    if (opts.managedMcp && !managed) {
      console.warn('[tillr] tillr-managed MCP servers skipped for claude: no helm MCP session or safe mode is on');
    }
    const skillsOff = [
      ...new Set([
        ...(opts.disabledSkills?.length ? claudeSkillKeysOff(this.homeDir, opts.disabledSkills, opts.cwd) : []),
        ...(opts.chatDisabledSkillIds?.length
          ? claudeChatSkillKeys(this.homeDir, opts.chatDisabledSkillIds, opts.cwd)
          : []),
      ]),
    ];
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
    } else if (opts.modelReset && opts.conversationId) {
      // A resumed conversation keeps its previous model unless one is passed.
      args.push('--model', claudeDefaultModel(this.getEnv(), opts.cwd, this.homeDir));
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
      if (opts.tillrMcp?.hookUrl) {
        args.push('--settings', buildClaudeHooksOnlySettings(opts.tillrMcp.hookUrl));
      }
    } else {
      if (opts.disableSkills) {
        args.push('--disable-slash-commands');
      }
      args.push('--settings', buildClaudeSessionSettings(opts.enabledMcps, this.homeDir, opts.tillrMcp?.hookUrl, skillsOff));
      // An empty managed set stays strict even without a tillr MCP session.
      if (managed || (opts.managedMcp && Object.keys(opts.managedMcp).length === 0)) {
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
    if (opts.tillrMcp) {
      // Injected regardless of safeMode/enabledMcps; keep Claude on tillr's approval tool.
      args.push('--mcp-config', tillrMcpConfigPath(opts.tillrMcp.sessionId));
      args.push('--allowedTools', 'mcp__tillr');
      // autoAllow is enforced by the tillr policy via mcp__tillr__approve, so tillr deny rules still win.
      args.push('--permission-prompt-tool', 'mcp__tillr__approve');
    }
    return args;
  }

  spawn(opts: SpawnOptions): AgentProcess {
    // claude reads only ~/.claude/skills; link the shared skills there before it scans.
    if (!opts.disableSkills && !opts.safeMode) linkClaudeSkills(this.homeDir, process.platform, opts.disabledSkills);
    if (opts.tillrMcp) {
      writeTillrMcpConfig(opts.tillrMcp.sessionId, opts.tillrMcp.url, opts.tillrMcp.token, !opts.safeMode ? opts.managedMcp : undefined, opts.tillrMcp.browserTools);
    }
    return spawnStreamJsonProcess(
      opts.binary ?? 'claude',
      this.buildArgs(opts),
      opts.cwd,
      'claude',
      () => ({
        ...this.getEnv(),
        ...(opts.tillrMcp ? { TILLR_HOOK_TOKEN: opts.tillrMcp.token } : {}),
      }),
    );
  }
}
