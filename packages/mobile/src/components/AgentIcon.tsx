import React from 'react';
import type { AgentType } from '@tillr/shared';

interface AgentIconProps {
  agent: AgentType;
  className?: string;
}

/**
 * Brand icons for Antigravity (4-point sparkle), OpenCode (brackets),
 * Codex (geometric hexagonal knot), Native (diamond), and Claude (8-ray starburst).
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

  if (agent === 'native') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <polygon points="12,2.5 21.5,12 12,21.5 2.5,12" />
        <polygon points="12,8 16,12 12,16 8,12" fill="currentColor" stroke="none" />
      </svg>
    );
  }

  if (agent === 'kimi') {
    // Simple "K" glyph: vertical stem plus two diagonal strokes.
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <line x1="7" y1="4.5" x2="7" y2="19.5" />
        <polyline points="17,4.5 7,12 17,19.5" />
      </svg>
    );
  }

  if (agent === 'grok') {
    // Stylized slash-circle mark matching the xAI Grok aesthetic.
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <circle cx="12" cy="12" r="7.5" />
        <line x1="5" y1="19" x2="19" y2="5" />
      </svg>
    );
  }

  if (agent === 'mistral') {
    // Crisp geometric pixel-"M" mark inspired by Mistral.
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={className}
      >
        <rect x="2" y="2" width="4" height="20" />
        <rect x="18" y="2" width="4" height="20" />
        <rect x="6" y="6" width="4" height="4" />
        <rect x="14" y="6" width="4" height="4" />
        <rect x="10" y="10" width="4" height="4" />
      </svg>
    );
  }

  if (agent === 'copilot') {
    // Goggles: two lenses joined by a bridge, with a head strap.
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <circle cx="7.5" cy="13" r="4" />
        <circle cx="16.5" cy="13" r="4" />
        <line x1="11.5" y1="13" x2="12.5" y2="13" />
        <path d="M3.5 13 L4.5 7 C8 5 16 5 19.5 7 L20.5 13" />
      </svg>
    );
  }

  if (agent === 'codex') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
      >
        <polygon points="12,2.5 20.2,7.25 20.2,16.75 12,21.5 3.8,16.75 3.8,7.25" />
        <polygon points="12,7.5 15.9,9.75 15.9,14.25 12,16.5 8.1,14.25 8.1,9.75" />
        <line x1="12" y1="2.5" x2="12" y2="7.5" />
        <line x1="20.2" y1="16.75" x2="15.9" y2="14.25" />
        <line x1="3.8" y1="16.75" x2="8.1" y2="14.25" />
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
