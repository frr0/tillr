import type { AgentType, ConversationSummary } from '@tillr/shared';
import type { AutomationContext } from './automation.js';
import type { WorktreeProjectStore } from '../worktreeProjects.js';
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
  /** When set, chats of session worktrees carry their `projectCwd`. */
  worktreeProjects?: Pick<WorktreeProjectStore, 'resolve'>;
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

  const store = options.worktreeProjects;
  const listed = store
    ? await Promise.all(
        results.map(async (c) => {
          const projectCwd = await store.resolve(c.cwd);
          return projectCwd && projectCwd !== c.cwd ? { ...c, projectCwd } : c;
        }),
      )
    : results;

  const matches = (folder: string | undefined) =>
    folder !== undefined && (folder === options.project || folder.endsWith(`/${options.project}`));
  const filtered = options.project ? listed.filter((c) => matches(c.cwd) || matches(c.projectCwd)) : listed;

  return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
