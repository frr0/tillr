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
  it('renders icon-only dual rings in HomeQuotaBar (Gemini + included Claude grouped, plus standalone Claude) and opens details on click', () => {
    render(<HomeQuotaBar quota={sampleQuota} />);

    const agyBtn = screen.getByRole('button', { name: /agy quota/i });
    const claudeBtn = screen.getByRole('button', { name: /claude quota/i });

    // No percentage text inside the header ring buttons
    expect(within(agyBtn).queryByText(/%/)).not.toBeInTheDocument();
    expect(within(claudeBtn).queryByText(/%/)).not.toBeInTheDocument();

    // AGY pill contains both Gemini and included Claude rings; Claude pill contains 1 ring
    expect(within(agyBtn).getByTitle(/gemini/i)).toBeInTheDocument();
    expect(within(agyBtn).getByTitle(/claude/i)).toBeInTheDocument();
    expect(within(claudeBtn).getByTitle(/claude/i)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(agyBtn);

    const dialog = screen.getByRole('dialog', { name: /agy quota details/i });
    expect(within(dialog).getByText('49%')).toBeInTheDocument();
    expect(within(dialog).getByText('69%')).toBeInTheDocument();
    expect(within(dialog).getByText('+ Claude')).toBeInTheDocument();
    expect(within(dialog).getByText('100%')).toBeInTheDocument();
    expect(within(dialog).getByText('95%')).toBeInTheDocument();

    fireEvent.click(claudeBtn);
    const claudeDialog = screen.getByRole('dialog', { name: /claude quota details/i });
    expect(within(claudeDialog).getByText('91%')).toBeInTheDocument();
    expect(within(claudeDialog).getByText('18%')).toBeInTheDocument();
  });

  it('renders icon-only dual rings in ChatQuotaPill for the active subscription and opens details on click', () => {
    const { rerender } = render(<ChatQuotaPill agent="agy" quota={sampleQuota.agy} />);

    const agyBtn = screen.getByRole('button', { name: /agy quota/i });
    expect(within(agyBtn).queryByText(/%/)).not.toBeInTheDocument();
    expect(within(agyBtn).getByTitle(/gemini/i)).toBeInTheDocument();
    expect(within(agyBtn).getByTitle(/claude/i)).toBeInTheDocument();

    fireEvent.click(agyBtn);
    const agyDialog = screen.getByRole('dialog', { name: /agy quota details/i });
    expect(within(agyDialog).getByText('49%')).toBeInTheDocument();
    expect(within(agyDialog).getByText('100%')).toBeInTheDocument();

    rerender(<ChatQuotaPill agent="claude" quota={sampleQuota.claude} />);
    const claudeBtn = screen.getByRole('button', { name: /claude quota/i });
    expect(within(claudeBtn).queryByText(/%/)).not.toBeInTheDocument();
    expect(within(claudeBtn).getByTitle(/claude/i)).toBeInTheDocument();
    expect(within(claudeBtn).queryByTitle(/gemini/i)).not.toBeInTheDocument();
  });
});
