import type { ProjectInfo } from '@shellgui/shared';
import { Check, Folder, FolderPlus, MessageCircle, Search } from 'lucide-react';

interface ProjectFolderListProps {
  projects: ProjectInfo[];
  /** Neutral folder offered first, for chats that do not belong to a project. */
  generalDir?: string;
  cwd: string;
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (path: string) => void;
  onCreateFolder?: (name: string) => void;
  creatingFolder?: boolean;
  listClassName?: string;
}

/** Searchable folder picker shared by the New Chat page and sheet. */
export function ProjectFolderList({
  projects,
  generalDir,
  cwd,
  query,
  onQueryChange,
  onSelect,
  onCreateFolder,
  creatingFolder = false,
  listClassName = '',
}: ProjectFolderListProps) {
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
  const filtered = projects.filter(
    (p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q),
  );

  const renderRow = (project: ProjectInfo, isGeneral = false) => {
    const selected = cwd === project.path;
    const Icon = isGeneral ? MessageCircle : Folder;
    return (
      <button
        key={project.path}
        type="button"
        onClick={() => onSelect(project.path)}
        className={`w-full flex items-center gap-2.5 px-3.5 py-3 text-left text-sm transition-colors ${
          selected
            ? 'bg-[#d97757]/15 text-[#f4f3ee] font-medium'
            : 'text-zinc-300 hover:bg-white/[0.03]'
        }`}
      >
        <Icon className={`w-4 h-4 shrink-0 ${selected ? 'text-[#d97757]' : 'text-zinc-500'}`} />
        <span className="truncate flex-1">
          {project.name}
          {isGeneral && <span className="ml-2 text-[11px] text-zinc-500">No project</span>}
        </span>
        {selected && <Check className="w-4 h-4 text-[#d97757] shrink-0" />}
      </button>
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
      <div
        className={`overflow-y-auto bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04] ${listClassName}`}
      >
        {showGeneral && generalDir && renderRow({ name: 'General', path: generalDir }, true)}
        {filtered.map((p) => renderRow(p))}
        {!showGeneral && filtered.length === 0 && (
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
