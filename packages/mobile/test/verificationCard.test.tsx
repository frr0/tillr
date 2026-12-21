import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  VerificationCard,
  applyVerificationEvent,
  deriveLiveVerification,
  gaveUpReasonText,
  markSupervisorFollowUp,
  type VerificationEntry,
} from '../src/components/VerificationCard';

const fail = { command: 'npm test', exitCode: 1, durationMs: 9000, outputTail: 'FAIL parser\nexpected 3, received 2' };
const ok = { command: 'npm run lint', exitCode: 0, durationMs: 4000, outputTail: '' };

function entry(over: Partial<VerificationEntry>): VerificationEntry {
  return {
    id: 'v1', seq: 1, kind: 'run', phase: 'failed', attempt: 0, maxRetries: 3,
    results: [fail], sentToAgent: false, afterMessageCount: 1, ...over,
  };
}

function client() {
  return { cancelSupervisor: vi.fn().mockResolvedValue({ cancelled: true }), runSupervisor: vi.fn().mockResolvedValue({ started: true }) };
}

function mockNarrow(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe('VerificationCard', () => {
  it('shows a running card with a Cancel button that calls the client', async () => {
    const c = client();
    render(<VerificationCard entry={entry({ phase: 'running', results: [], attempt: 1 })} sessionId="s1" client={c} />);
    expect(screen.getByText(/Verifying/)).toBeInTheDocument();
    expect(screen.getByText('retry 1/3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(c.cancelSupervisor).toHaveBeenCalledWith('s1'));
  });

  it('collapses a passed card to a summary and expands on tap', () => {
    render(<VerificationCard entry={entry({ phase: 'passed', results: [{ ...ok, command: 'npm test' }, ok] })} sessionId="s1" client={client()} />);
    expect(screen.getByText('✔ Verification passed')).toBeInTheDocument();
    expect(screen.getByText('npm test 4s ✔ · npm run lint 4s ✔')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Verification passed' }));
    expect(screen.queryByText('npm test 4s ✔ · npm run lint 4s ✔')).not.toBeInTheDocument();
    expect(screen.getByText('npm run lint')).toBeInTheDocument();
  });

  it('shows failed rows, expands the output inline on desktop and the follow-up footer', () => {
    mockNarrow(false);
    render(<VerificationCard entry={entry({ attempt: 1, sentToAgent: true })} sessionId="s1" client={client()} />);
    expect(screen.getByText('✖ Verification failed')).toBeInTheDocument();
    expect(screen.getByText('exit 1')).toBeInTheDocument();
    expect(screen.queryByLabelText('Command output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /show output of npm test/i }));
    expect(screen.getByLabelText('Command output')).toHaveTextContent('expected 3, received 2');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // Daemon follow-up text numbers attempts as attempt + 1.
    expect(screen.getByText('↻ Sent to the agent (attempt 2/3)')).toBeInTheDocument();
  });

  it('opens the output tail in a bottom sheet on narrow screens', () => {
    mockNarrow(true);
    render(<VerificationCard entry={entry({})} sessionId="s1" client={client()} />);
    fireEvent.click(screen.getByRole('button', { name: /show output of npm test/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Command output')).toHaveTextContent('FAIL parser');
  });

  it('renders gave_up with a human reason, Retry now and Show output', async () => {
    mockNarrow(false);
    const c = client();
    render(<VerificationCard entry={entry({ kind: 'gave_up', reason: 'quota_12_below_15' })} sessionId="s1" client={c} />);
    expect(screen.getByText(/Supervisor stopped: quota 12% < 15%/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    await waitFor(() => expect(c.runSupervisor).toHaveBeenCalledWith('s1'));
    fireEvent.click(screen.getByRole('button', { name: 'Show output' }));
    expect(screen.getByLabelText('Command output')).toHaveTextContent('FAIL parser');
    expect(screen.getByRole('button', { name: 'Hide output' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows a retry error without crashing', async () => {
    const c = client();
    c.runSupervisor.mockRejectedValue(new Error('A turn is in progress'));
    render(<VerificationCard entry={entry({ kind: 'gave_up', reason: 'max_retries', results: [] })} sessionId="s1" client={c} />);
    expect(screen.queryByRole('button', { name: 'Show output' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A turn is in progress');
  });
});

describe('verification entry helpers', () => {
  const ev = (phase: 'running' | 'passed' | 'failed' | 'gave_up' | 'skipped', attempt = 0, extra = {}) =>
    ({ type: 'verification' as const, phase, attempt, maxRetries: 3, results: [], ...extra });

  it('builds one card per run, ignores skipped and replayed seqs', () => {
    let entries: VerificationEntry[] = [];
    entries = applyVerificationEvent(entries, ev('skipped'), 1, 1);
    expect(entries).toEqual([]);
    entries = applyVerificationEvent(entries, ev('running'), 2, 1);
    entries = applyVerificationEvent(entries, ev('failed', 0, { results: [fail] }), 3, 1);
    entries = applyVerificationEvent(entries, ev('failed', 0, { results: [fail] }), 3, 1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ phase: 'failed', afterMessageCount: 1, results: [fail] });
    entries = markSupervisorFollowUp(entries);
    expect(entries[0].sentToAgent).toBe(true);
    entries = applyVerificationEvent(entries, ev('running', 1), 5, 2);
    entries = applyVerificationEvent(entries, ev('gave_up', 1, { reason: 'interrupted' }), 6, 2);
    expect(entries.map((e) => [e.kind, e.phase])).toEqual([['run', 'failed'], ['run', 'cancelled'], ['gave_up', 'failed']]);
    expect(deriveLiveVerification(entries)).toEqual({ phase: 'gave_up', attempt: 1, maxRetries: 3 });
    expect(deriveLiveVerification([])).toBeNull();
  });

  it('maps gave_up reasons', () => {
    expect(gaveUpReasonText('max_retries')).toBe('max retries reached');
    expect(gaveUpReasonText('stall_repeated_failure')).toBe('same error twice');
    expect(gaveUpReasonText('stall_no_file_changes')).toBe('fix turn changed no files');
    expect(gaveUpReasonText('stall_no_activity')).toBe('no activity for 10 min');
    expect(gaveUpReasonText('interrupted')).toBe('interrupted');
  });
});
