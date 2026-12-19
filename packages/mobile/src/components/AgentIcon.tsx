import React from 'react';
import type { AgentType } from '@shellgui/shared';

interface AgentIconProps {
  agent: AgentType;
  className?: string;
}

/**
 * Brand icons for Antigravity (4-point curved sparkle) and Claude (8-ray starburst).
 */
export function AgentIcon({ agent, className = 'w-3.5 h-3.5' }: AgentIconProps) {
  if (agent === 'agy') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={className}
      >
        <path d="M12 1.5C13.1 8.2 15.8 10.9 22.5 12C15.8 13.1 13.1 15.8 12 22.5C10.9 15.8 8.2 13.1 1.5 12C8.2 10.9 10.9 8.2 12 1.5Z" />
      </svg>
    );
  }

  if (agent === 'opencode') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <polyline points="8,7 3,12 8,17" />
        <polyline points="16,7 21,12 16,17" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.3"
      strokeLinecap="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
      <line x1="12" y1="12" x2="21.2" y2="13.7" />
      <line x1="12" y1="12" x2="17.1" y2="18.9" />
      <line x1="12" y1="12" x2="10.3" y2="21.2" />
      <line x1="12" y1="12" x2="5.1" y2="17.1" />
      <line x1="12" y1="12" x2="2.8" y2="10.3" />
      <line x1="12" y1="12" x2="6.9" y2="5.1" />
      <line x1="12" y1="12" x2="13.7" y2="2.8" />
      <line x1="12" y1="12" x2="18.9" y2="6.9" />
    </svg>
  );
}
