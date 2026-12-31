export function WorktreeBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`shrink-0 whitespace-nowrap rounded-full bg-elevated px-1.5 text-[10px] leading-4 text-muted ${className}`}
    >
      worktree
    </span>
  );
}
