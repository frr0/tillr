/**
 * tillr brand monogram: a "T" with a warm terracotta crossbar and a neutral stem
 * (currentColor). Same "T" as the app icon, without the square background.
 */
export function TillrMark({ className = 'w-8 h-8' }: { className?: string }) {
  return (
    <svg viewBox="34 33 40 42" className={className} aria-hidden="true" focusable="false">
      <rect x="34" y="33" width="40" height="10" rx="3" fill="#d97757" />
      <rect x="49" y="46" width="10" height="29" rx="3" fill="currentColor" />
    </svg>
  );
}

/**
 * Wordmark (accessible name "tillr"): the monogram stands in for the leading "t",
 * followed by a dotless "ıllr" that tucks under the crossbar (negative margin
 * cancels the crossbar overhang). Sized in em so it scales with the font-size.
 */
export function TillrWordmark({ className = '' }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="tillr"
      className={`inline-flex items-baseline font-semibold tracking-tight text-zinc-400 ${className}`}
    >
      <TillrMark className="inline-block h-[0.72em] w-auto shrink-0 mr-[-0.16em]" />
      <span aria-hidden="true">ıllr</span>
    </span>
  );
}
