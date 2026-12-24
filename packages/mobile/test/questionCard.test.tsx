import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QUESTION_ARM_MS, QuestionCard, type QuestionRequest } from '../src/components/QuestionCard';

let now = 1_000_000;

beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setup(extra: Partial<QuestionRequest> = {}, armed = true) {
  const onResolve = vi.fn().mockResolvedValue(undefined);
  const onNotFound = vi.fn();
  const request = {
    type: 'user_question',
    requestId: 'q1',
    question: 'Pick?',
    options: ['a', 'b', 'c'],
    timestamp: '',
    seq: 1,
    ...extra,
  } as QuestionRequest;
  render(<QuestionCard request={request} onResolve={onResolve} onNotFound={onNotFound} />);
  if (armed) now += QUESTION_ARM_MS;
  return { onResolve };
}

describe('QuestionCard', () => {
  it('ignores option taps and Send until the arm delay has elapsed', async () => {
    const { onResolve } = setup({}, false);
    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    fireEvent.change(screen.getByLabelText('Other answer'), { target: { value: 'x' } });
    fireEvent.submit(screen.getByLabelText('Other answer').closest('form')!);
    expect(onResolve).not.toHaveBeenCalled();
    now += QUESTION_ARM_MS;
    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith('q1', { answer: 'b' }));
  });

  it('single-select sends immediately on option click', async () => {
    const { onResolve } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'b' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith('q1', { answer: 'b' }));
  });

  it('multi-select toggles and deselects without sending', () => {
    const { onResolve } = setup({ multiSelect: true });
    const a = screen.getByRole('button', { name: /a$/ });
    expect(a).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeEnabled();
    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled();
    expect(onResolve).not.toHaveBeenCalled();
  });

  it('multi-select submits selected labels in option order plus Other text', async () => {
    const { onResolve } = setup({ multiSelect: true });
    fireEvent.click(screen.getByRole('button', { name: /c$/ }));
    fireEvent.click(screen.getByRole('button', { name: /a$/ }));
    fireEvent.change(screen.getByLabelText('Other answer'), { target: { value: ' extra ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith('q1', { answer: 'a, c, extra' }));
  });

  it('multi-select submits Other text alone via Enter', async () => {
    const { onResolve } = setup({ multiSelect: true });
    const input = screen.getByLabelText('Other answer');
    fireEvent.change(input, { target: { value: 'only' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith('q1', { answer: 'only' }));
  });

  it('shows progress counter in header for multi-question batches', () => {
    setup({ questionIndex: 1, questionTotal: 3 });
    expect(screen.getByRole('heading', { name: /Question from the agent \(1\/3\)/ })).toBeInTheDocument();
  });

  it('keeps default header for single questions', () => {
    setup({ questionIndex: 1, questionTotal: 1 });
    expect(screen.getByRole('heading', { name: /Question from the agent$/ })).toBeInTheDocument();
  });
});
