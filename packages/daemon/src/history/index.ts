import type { AgentType, ConversationSummary } from '@shellgui/shared';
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

export {
  defaultAgyBrainDir,
  isValidConversationId,
  listAgyConversations,
  readAgyConversation,
  defaultClaudeProjectsDir,
  listClaudeConversations,
  readClaudeConversation,
};

export interface ListAllConversationsOptions {
  agent?: AgentType;
  project?: string;
  projectsRoot?: string;
  generalDir?: string;
  brainDir?: string;
  claudeProjectsDir?: string;
  activeIds?: Set<string>;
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
      ),
    );
  }
  if (!options.agent || options.agent === 'claude') {
    tasks.push(listClaudeConversations(options.claudeProjectsDir, options.activeIds));
  }

  const results = (await Promise.all(tasks)).flat();

  const filtered = options.project
    ? results.filter((c) => c.cwd === options.project || c.cwd.endsWith(`/${options.project}`))
    : results;

  return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
