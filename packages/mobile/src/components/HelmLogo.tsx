/** Helm app logo — same "H" monogram as the Android launcher icon (desktop/assets/helm-icon.svg). */
export function HelmLogo({ className = 'w-8 h-8' }: { className?: string }) {
  return (
    <svg viewBox="18 18 72 72" className={className} role="img" aria-label="Helm">
      <defs>
        <linearGradient id="helm-logo-bg" x1="16" y1="10" x2="92" y2="98" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#282623" />
          <stop offset="1" stopColor="#111110" />
        </linearGradient>
      </defs>
      <rect x="18.5" y="18.5" width="71" height="71" rx="16" fill="url(#helm-logo-bg)" stroke="#383632" />
      <rect x="34" y="33" width="11" height="42" rx="3" fill="#F4F3EE" />
      <rect x="63" y="33" width="11" height="42" rx="3" fill="#F4F3EE" />
      <rect x="40.5" y="49.5" width="27" height="9" rx="2.5" fill="#D97757" />
    </svg>
  );
}

/** The monogram without its square background: grey bars (currentColor) and the orange crossbar. */
export function HelmMark({ className = 'w-8 h-8' }: { className?: string }) {
  return (
    <svg viewBox="34 33 40 42" className={className} aria-hidden="true" focusable="false">
      <rect x="34" y="33" width="11" height="42" rx="3" fill="currentColor" />
      <rect x="63" y="33" width="11" height="42" rx="3" fill="currentColor" />
      <rect x="40.5" y="49.5" width="27" height="9" rx="2.5" fill="#D97757" />
    </svg>
  );
}
