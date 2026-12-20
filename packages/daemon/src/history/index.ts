import type { AgentType, ConversationSummary } from '@shellgui/shared';
import type { AutomationContext } from './automation.js';
import {
  defaultAgyBrainDir,
  isValidConversationId,
  listAgyConversations,
  readAgyConversation,
} from './agyHistory.js';
import {
  defaultClaudeProjectsDir,
  listClaudeConversations,
  readClaudeConversation,
} from './claudeHistory.js';
import {
  defaultOpencodeDbPath,
  listOpencodeConversations,
  readOpencodeConversation,
} from './opencodeHistory.js';
import {
  defaultCodexSessionsDir,
  listCodexConversations,
  readCodexConversation,
} from './codexHistory.js';

export {
  classifyAutomated,
  defaultAgySummariesDbPath,
  isReviewerPrompt,
  readAgyParentIds,
  type AutomationContext,
  type AutomationSignals,
} from './automation.js';

export {
  defaultAgyBrainDir,
  isValidConversationId,
  listAgyConversations,
  readAgyConversation,
  defaultClaudeProjectsDir,
  listClaudeConversations,
  readClaudeConversation,
  defaultOpencodeDbPath,
  listOpencodeConversations,
  readOpencodeConversation,
  defaultCodexSessionsDir,
  listCodexConversations,
  readCodexConversation,
};

export interface ListAllConversationsOptions {
  agent?: AgentType;
  project?: string;
  projectsRoot?: string;
  generalDir?: string;
  brainDir?: string;
  claudeProjectsDir?: string;
  opencodeDbPath?: string;
  codexSessionsDir?: string;
  activeIds?: Set<string>;
  /** When set, chats started by automation are flagged `automated`. */
  automation?: AutomationContext;
}

export async function listAllConversations(
  options: ListAllConversationsOptions = {},
): Promise<ConversationSummary[]> {
  const tasks: Promise<ConversationSummary[]>[] = [];

  if (!options.agent || options.agent === 'agy') {
    tasks.push(
      listAgyConversations(
        options.brainDir,
        options.activeIds,
        options.projectsRoot,
        options.generalDir,
        options.automation,
      ),
    );
  }
  if (!options.agent || options.agent === 'claude') {
    tasks.push(listClaudeConversations(options.claudeProjectsDir, options.activeIds, options.automation));
  }
  if (!options.agent || options.agent === 'opencode') {
    tasks.push(listOpencodeConversations(options.opencodeDbPath, options.activeIds));
  }
  if (!options.agent || options.agent === 'codex') {
    tasks.push(listCodexConversations(options.codexSessionsDir, options.activeIds));
  }

  const results = (await Promise.all(tasks)).flat();

  const filtered = options.project
    ? results.filter((c) => c.cwd === options.project || c.cwd.endsWith(`/${options.project}`))
    : results;

  return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
