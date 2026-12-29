import { describe, expect, it } from 'vitest';
import { describeActionFailure, humanizeLastError } from '../src/schedules/scheduleFormat';

describe('describeActionFailure', () => {
  it('treats a preflight skip as an informational notice with the skip breakdown', () => {
    const err = Object.assign(new Error('No eligible open issues (checked 6, skipped 6)'), {
      status: 409,
      code: 'no_eligible_issues',
      detail: '4 with an open PR, 2 not matching labels',
    });
    expect(describeActionFailure(err, 'Failed')).toEqual({
      kind: 'info',
      message:
        'No eligible open issues (checked 6, skipped 6). Skipped: 4 with an open PR, 2 not matching labels.',
    });
  });

  it('keeps other failures as errors and falls back when the message is empty', () => {
    expect(describeActionFailure(new Error('Schedule is busy'), 'Failed')).toEqual({
      kind: 'error',
      message: 'Schedule is busy',
    });
    expect(describeActionFailure(new Error(''), 'Failed to trigger schedule.')).toEqual({
      kind: 'error',
      message: 'Failed to trigger schedule.',
    });
  });
});

describe('humanizeLastError', () => {
  it('rewrites daemon jargon and passes unknown text through', () => {
    expect(humanizeLastError('Session stopped before completing turn')).toBe(
      'The session ended before the run finished.',
    );
    expect(humanizeLastError('spawn failed')).toBe('spawn failed');
  });
});
