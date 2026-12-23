/**
 * tillr brand monogram: neutral bars (currentColor) plus the warm terracotta crossbar.
 * Same "H" as the app icon, without the square background.
 */
export function HelmMark({ className = 'w-8 h-8' }: { className?: string }) {
  return (
    <svg viewBox="34 33 40 42" className={className} aria-hidden="true" focusable="false">
      <rect x="34" y="33" width="11" height="42" rx="3" fill="currentColor" />
      <rect x="63" y="33" width="11" height="42" rx="3" fill="currentColor" />
      <rect x="40.5" y="49.5" width="27" height="9" rx="2.5" fill="#d97757" />
    </svg>
  );
}

/**
 * Wordmark (accessible name "tillr") whose visual is still the [H]elm monogram form;
 * replacing it with a "tillr" visual is deferred.
 * Sized in em so it scales with the surrounding font-size.
 */
export function HelmWordmark({ className = '' }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="tillr"
      className={`inline-flex items-baseline font-semibold tracking-tight text-zinc-400 ${className}`}
    >
      <HelmMark className="inline-block h-[0.72em] w-auto shrink-0 mr-[0.04em]" />
      <span aria-hidden="true">elm</span>
    </span>
  );
}
