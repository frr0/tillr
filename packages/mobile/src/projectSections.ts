import type { ConversationSummary, ProjectInfo } from '@tillr/shared';

export const MAX_RECENT_PROJECTS = 5;

export interface ProjectSections {
  pinned: ProjectInfo[];
  /** Unpinned projects with conversations, most recently used first. */
  recent: ProjectInfo[];
  others: ProjectInfo[];
}

/** Splits projects into disjoint picker sections; each keeps the daemon's order except `recent`. */
export function groupProjects(
  projects: ProjectInfo[],
  conversations: Pick<ConversationSummary, 'cwd' | 'projectCwd' | 'updatedAt' | 'automated'>[],
): ProjectSections {
  const lastUsed = new Map<string, string>();
  for (const { cwd: chatCwd, projectCwd, updatedAt, automated } of conversations) {
    // Automated chats say nothing about which projects the user works in.
    if (automated) continue;
    const cwd = projectCwd ?? chatCwd;
    const project = projects.find((p) => cwd === p.path || cwd.startsWith(`${p.path}/`));
    if (project && updatedAt > (lastUsed.get(project.path) ?? '')) {
      lastUsed.set(project.path, updatedAt);
    }
  }
  const usedAt = (p: ProjectInfo) => lastUsed.get(p.path) ?? '';

  const pinned = projects.filter((p) => p.pinned);
  const recent = projects
    .filter((p) => !p.pinned && lastUsed.has(p.path))
    .sort((a, b) => (usedAt(b) > usedAt(a) ? 1 : usedAt(b) < usedAt(a) ? -1 : 0))
    .slice(0, MAX_RECENT_PROJECTS);
  const others = projects.filter((p) => !p.pinned && !recent.includes(p));
  return { pinned, recent, others };
}
