import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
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
  it('renders compact header quota badges with AGY secondary Claude percentages and expands details on click', () => {
    render(<HomeQuotaBar quota={sampleQuota} />);

    const agyBtn = screen.getByRole('button', { name: /agy quota/i });
    const claudeBtn = screen.getByRole('button', { name: /claude quota/i });

    expect(within(agyBtn).getByText('49%')).toBeInTheDocument();
    expect(within(agyBtn).getByText('69%')).toBeInTheDocument();
    expect(within(agyBtn).getByText('100%')).toBeInTheDocument();
    expect(within(agyBtn).getByText('95%')).toBeInTheDocument();

    expect(within(claudeBtn).getByText('91%')).toBeInTheDocument();
    expect(within(claudeBtn).getByText('18%')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(agyBtn);

    const dialog = screen.getByRole('dialog', { name: /agy quota details/i });
    expect(within(dialog).getByText('+ Claude')).toBeInTheDocument();
    expect(within(dialog).getByText('100%')).toBeInTheDocument();
    expect(within(dialog).getByText('95%')).toBeInTheDocument();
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
