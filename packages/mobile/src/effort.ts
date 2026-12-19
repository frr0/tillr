import type { EffortLevel, ModelOption } from '@shellgui/shared';

const DEFAULT_EFFORTS: EffortLevel[] = ['low', 'medium', 'high'];

/** Effort levels to offer for a model; the common ones when the model does not say. */
export function effortsFor(models: ModelOption[] | undefined, model: string | undefined): EffortLevel[] {
  return models?.find((m) => m.value === model)?.efforts ?? DEFAULT_EFFORTS;
}

/** Next effort in the cycle Auto -> lowest -> ... -> highest -> Auto. */
export function cycleEffort(
  cur: EffortLevel | undefined,
  efforts: EffortLevel[],
): EffortLevel | undefined {
  if (!cur) return efforts[0];
  const index = efforts.indexOf(cur);
  return index === -1 ? undefined : efforts[index + 1];
}

export function effortLabel(effort: EffortLevel | undefined): string {
  if (!effort) return 'Auto';
  if (effort === 'xhigh') return 'XHigh';
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}
