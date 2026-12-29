export function WorktreeBadge({ className = '' }: { className?: string }) {
  return (
    <span
      className={`shrink-0 whitespace-nowrap rounded-full border border-white/[0.08] bg-white/[0.04] px-1.5 text-[10px] leading-4 text-zinc-500 ${className}`}
    >
      worktree
    </span>
  );
}
