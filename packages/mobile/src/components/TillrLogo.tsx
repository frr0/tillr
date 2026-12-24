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
 * Geometric wordmark (accessible name "tillr"): square bars on a 20-unit grid.
 * A golden crossbar spans the "t" stem and the dotless "ı", followed by two tall
 * "l" bars and an "r" made of a stem plus a right arm. Bars use currentColor;
 * height is in em so it scales with the surrounding font-size.
 */
export function TillrWordmark({ className = '' }: { className?: string }) {
  return (
    <span role="img" aria-label="tillr" className={`inline-flex items-center text-[#706f6b] ${className}`}>
      <svg viewBox="0 0 260 160" className="h-[0.8em] w-auto" aria-hidden="true" focusable="false">
        <rect x="0" y="0" width="100" height="22" fill="#e5c07b" />
        <rect x="40" y="46" width="20" height="114" fill="currentColor" />
        <rect x="80" y="46" width="20" height="114" fill="currentColor" />
        <rect x="120" y="0" width="20" height="160" fill="currentColor" />
        <rect x="160" y="0" width="20" height="160" fill="currentColor" />
        <rect x="200" y="46" width="20" height="114" fill="currentColor" />
        <rect x="200" y="46" width="60" height="22" fill="currentColor" />
      </svg>
    </span>
  );
}
