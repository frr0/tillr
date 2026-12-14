import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { QuotaResponse } from '@shellgui/shared';
import { HomeQuotaBar, ChatQuotaPill } from '../src/components/QuotaStrip';

const sampleQuota: QuotaResponse = {
  agy: {
    fiveHourRemaining: 49,
    weeklyRemaining: 69,
    weeklyResets: '2026-12-16 11:10 CET',
    secondary: {
      label: 'Claude',
      fiveHourRemaining: 100,
      weeklyRemaining: 95,
      weeklyResets: '2026-12-16 14:08 CET',
    },
    updatedAt: '2026-12-14T10:00:00Z',
  },
  claude: {
    fiveHourRemaining: 91,
    weeklyRemaining: 18,
    weeklyResets: 'Dec 15, 4am (Europe/Rome)',
    updatedAt: '2026-12-14T10:00:00Z',
  },
};

describe('QuotaStrip', () => {
  it('renders secondary Claude percentages inside the agy card', () => {
    render(<HomeQuotaBar quota={sampleQuota} />);

    expect(screen.getByText('+ Claude')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('95%')).toBeInTheDocument();
  });

  it('toggles ChatQuotaPill between Gemini and included Claude quota on click', () => {
    render(<ChatQuotaPill quota={sampleQuota.agy} />);

    expect(screen.getByText('49%')).toBeInTheDocument();
    expect(screen.getByText('69%')).toBeInTheDocument();

    const btn = screen.getByRole('button', { name: /showing gemini quota/i });
    fireEvent.click(btn);

    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('95%')).toBeInTheDocument();
  });
});
