import { useState } from 'react';
import type { ConversationSummary, ProjectInfo } from '@shellgui/shared';
import { Check, Folder, FolderPlus, MessageCircle, Pin, Search } from 'lucide-react';
import { groupProjects } from '../projectSections';

interface ProjectFolderListProps {
  projects: ProjectInfo[];
  /** Used to derive the recently used projects. */
  conversations?: ConversationSummary[];
  /** Neutral folder offered first, for chats that do not belong to a project. */
  generalDir?: string;
  cwd: string;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (path: string) => void;
  onCreateFolder?: (name: string) => void;
  onTogglePin?: (path: string, pinned: boolean) => Promise<void>;
  creatingFolder?: boolean;
  listClassName?: string;
}

/** Searchable folder picker shared by the New Chat page and sheet. */
export function ProjectFolderList({
  projects,
  conversations = [],
  generalDir,
  cwd,
  query,
  onQueryChange,
  onSelect,
  onCreateFolder,
  onTogglePin,
  creatingFolder = false,
  listClassName = '',
}: ProjectFolderListProps) {
  const [pinningPath, setPinningPath] = useState<string | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);

  if (projects.length === 0 && !generalDir) {
    return (
      <input
        type="text"
        value={cwd}
        onChange={(e) => onSelect(e.target.value)}
        placeholder="/home/francesco/Progetti/..."
        className="w-full rounded-xl bg-[#171715] border border-white/[0.08] px-3.5 py-3 text-sm text-zinc-100"
      />
    );
  }

  const q = query.trim().toLowerCase();
  const showGeneral = Boolean(generalDir) && 'general'.includes(q);
  const matches = (p: ProjectInfo) =>
    !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q);
  const groups = groupProjects(projects, conversations);
  const sections = [
    { title: 'Pinned', items: groups.pinned.filter(matches) },
    { title: 'Recent', items: groups.recent.filter(matches) },
    { title: 'All projects', items: groups.others.filter(matches) },
  ].filter((section) => section.items.length > 0);

  const togglePin = async (project: ProjectInfo) => {
    if (!onTogglePin || pinningPath) return;
    setPinningPath(project.path);
    setPinError(null);
    try {
      await onTogglePin(project.path, !project.pinned);
    } catch (err) {
      setPinError((err as Error).message || 'Failed to update pin');
    } finally {
      setPinningPath(null);
    }
  };

  const renderRow = (project: ProjectInfo, isGeneral = false) => {
    const selected = cwd === project.path;
    const Icon = isGeneral ? MessageCircle : Folder;
    return (
      <div
        key={project.path}
        className={`flex items-center text-sm transition-colors ${
          selected
            ? 'bg-[#d97757]/15 text-[#f4f3ee] font-medium'
            : 'text-zinc-300 hover:bg-white/[0.03]'
        }`}
      >
        <button
          type="button"
          onClick={() => onSelect(project.path)}
          className="min-w-0 flex-1 flex items-center gap-2.5 px-3.5 py-3 text-left"
        >
          <Icon className={`w-4 h-4 shrink-0 ${selected ? 'text-[#d97757]' : 'text-zinc-500'}`} />
          <span className="truncate flex-1">
            {project.name}
            {isGeneral && <span className="ml-2 text-[11px] text-zinc-500">No project</span>}
          </span>
          {selected && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
        </button>
        {onTogglePin && !isGeneral && (
          <button
            type="button"
            onClick={() => void togglePin(project)}
            disabled={pinningPath !== null}
            aria-label={`${project.pinned ? 'Unpin' : 'Pin'} project ${project.name}`}
            className={`w-11 h-11 flex items-center justify-center shrink-0 disabled:opacity-50 ${
              project.pinned ? 'text-[#d97757]' : 'text-zinc-600 hover:text-zinc-300'
            }`}
          >
            <Pin className={`w-4 h-4 ${project.pinned ? 'fill-current' : ''}`} />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="relative">
        <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search project folder..."
          className="w-full rounded-full bg-[#171715] border border-white/[0.08] pl-10 pr-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-[#d97757]/60"
        />
      </div>
      {pinError && <p className="text-xs text-red-400">{pinError}</p>}
      <div
        className={`overflow-y-auto bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04] ${listClassName}`}
      >
        {showGeneral && generalDir && renderRow({ name: 'General', path: generalDir }, true)}
        {sections.map((section) => (
          <div
            key={section.title}
            role="group"
            aria-label={section.title}
            className="divide-y divide-white/[0.04]"
          >
            <div className="px-3.5 pt-2.5 pb-1 text-[11px] font-medium text-zinc-500">
              {section.title}
            </div>
            {section.items.map((p) => renderRow(p))}
          </div>
        ))}
        {!showGeneral && sections.length === 0 && (
          <div className="px-3.5 py-4 text-center space-y-2">
            <p className="text-xs text-zinc-500">No matching folders</p>
            {onCreateFolder && query.trim() && (
              <button
                type="button"
                disabled={creatingFolder}
                onClick={() => onCreateFolder(query.trim())}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#d97757]/15 border border-[#d97757]/40 px-3 py-1.5 text-xs font-medium text-[#e8967a]"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                Create &quot;{query.trim()}&quot;
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
