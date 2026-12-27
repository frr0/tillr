import { describe, expect, it } from 'vitest';
import type { QuotaPacedTrigger, QuotaResponse } from '@tillr/shared';
import { evaluateQuotaPacedPlan } from '../src/scheduler/quotaPacing.js';

const nowMs = Date.parse('2026-12-14T10:00:00Z');
const jitterMs = 15_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function claudeQuota(
  weeklyRemaining: number,
  weeklyLeftMs: number,
  fiveHourLeftMs = 3 * HOUR,
): QuotaResponse {
  const updatedAt = new Date(nowMs).toISOString();
  return {
    agy: { fiveHourRemaining: null, weeklyRemaining: null, updatedAt },
    claude: {
      fiveHourRemaining: 90,
      weeklyRemaining,
      fiveHourResets: new Date(nowMs + fiveHourLeftMs).toISOString(),
      weeklyResets: new Date(nowMs + weeklyLeftMs).toISOString(),
      updatedAt,
    },
  };
}

const trigger: QuotaPacedTrigger = { kind: 'quota_paced', buckets: [{ bucket: 'claude' }] };
const plan = (quota: QuotaResponse, at = nowMs) =>
  evaluateQuotaPacedPlan(trigger, quota, { nowMs: at, jitterMs });

describe('quota_paced weekly pace gate', () => {
  it('blocks 14% with 2.45 days left and reports when it resumes', () => {
    const res = plan(claudeQuota(14, 2.45 * DAY));
    expect(res.shouldRun).toBe(false);
    expect(res.candidates[0]).toMatchObject({
      eligible: false,
      reason: 'Weekly pace 0.40 is below 1.20; resumes in 1d 15h',
      weeklyResetsAt: new Date(nowMs + 2.45 * DAY).toISOString(),
    });
    expect(res.candidates[0].weeklyPaceRatio).toBeCloseTo(0.4, 5);
  });

  it('wakes at the pace resume time and is eligible there', () => {
    const quota = claudeQuota(14, 2.45 * DAY);
    const resumeAt = nowMs + 2.45 * DAY - Math.floor((0.14 / 1.2) * 7 * DAY);
    const before = plan(quota, resumeAt - 30 * 60_000);
    expect(before.shouldRun).toBe(false);
    expect(before.nextWakeupAt).toBe(new Date(resumeAt + jitterMs).toISOString());
    expect(plan(quota, resumeAt).shouldRun).toBe(true);
  });

  it('wakes 12h before the weekly reset when pace alone would resume later', () => {
    const quota = claudeQuota(6, 2 * DAY);
    const boundary = nowMs + 2 * DAY - 12 * HOUR;
    const before = plan(quota, boundary - 30 * 60_000);
    expect(before.shouldRun).toBe(false);
    expect(before.nextWakeupAt).toBe(new Date(boundary + jitterMs).toISOString());
    expect(plan(quota, boundary).shouldRun).toBe(true);
  });

  it('allows 21% with 1.16 days left and a fresh week at 100%', () => {
    expect(plan(claudeQuota(21, 1.16 * DAY)).shouldRun).toBe(true);
    expect(plan(claudeQuota(100, 7 * DAY)).shouldRun).toBe(true);
  });

  it('is not bypassed by expiring 5h surplus', () => {
    const res = plan(claudeQuota(14, 2.45 * DAY, 30 * 60_000));
    expect(res.shouldRun).toBe(false);
    expect(res.candidates[0].expiringSurplus).toBe(true);
  });

  it('does not apply within the last 12h of the week', () => {
    expect(plan(claudeQuota(8, 12 * HOUR)).shouldRun).toBe(true);
    expect(plan(claudeQuota(8, 13 * HOUR)).shouldRun).toBe(false);
  });

  it('keeps pace telemetry on other blocked branches', () => {
    const res = plan(claudeQuota(4, 3 * DAY));
    expect(res.candidates[0].reason).toMatch(/reserve floor/);
    expect(res.candidates[0].weeklyPaceRatio).toBeDefined();
  });
});

describe('quota_paced bucket/model coherence', () => {
  const quota: QuotaResponse = {
    agy: {
      fiveHourRemaining: 90,
      weeklyRemaining: 90,
      secondary: { label: 'Claude', fiveHourRemaining: 100, weeklyRemaining: 100 },
      updatedAt: new Date(nowMs).toISOString(),
    },
    claude: { fiveHourRemaining: 90, weeklyRemaining: 90, updatedAt: new Date(nowMs).toISOString() },
  };
  const evaluate = (
    buckets: QuotaPacedTrigger['buckets'],
    newSessionModel?: { actionModel?: string },
  ) =>
    evaluateQuotaPacedPlan({ kind: 'quota_paced', buckets }, quota, {
      nowMs,
      ...(newSessionModel ? { newSessionModel } : {}),
    });

  it('rejects agy buckets with a missing or mismatched model', () => {
    const res = evaluate(
      [{ bucket: 'agy:claude' }, { bucket: 'agy:gemini', model: 'claude-sonnet-4' }],
      {},
    );
    expect(res.shouldRun).toBe(false);
    expect(res.candidates[0].reason).toBe(
      'Set a Claude model for this bucket (agy would use its default)',
    );
    expect(res.candidates[1].reason).toMatch(/Set a Gemini model/);
  });

  it('accepts a matching bucket or action model and leaves claude alone', () => {
    expect(evaluate([{ bucket: 'agy:claude', model: 'Claude-Sonnet-4' }], {}).shouldRun).toBe(true);
    expect(evaluate([{ bucket: 'agy:gemini' }], { actionModel: 'gemini-3' }).shouldRun).toBe(true);
    expect(evaluate([{ bucket: 'claude' }], {}).shouldRun).toBe(true);
  });

  it('is skipped for orch evaluations', () => {
    expect(evaluate([{ bucket: 'agy:claude' }]).shouldRun).toBe(true);
  });
});
