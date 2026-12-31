/** Thresholds on the remaining share, the same as `quota_color` in desktop/src/theme.rs. */
export function quotaTextColor(pct: number | null): string {
  if (pct === null) return 'text-dim';
  if (pct <= 15) return 'text-danger';
  if (pct <= 40) return 'text-warning';
  return 'text-success';
}

export function quotaBarColor(pct: number | null): string {
  if (pct === null) return 'bg-accent-soft';
  if (pct <= 15) return 'bg-danger';
  if (pct <= 40) return 'bg-warning';
  return 'bg-success';
}
