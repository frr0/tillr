import type { NativeBillingMode, ScheduleMissedPolicy } from '@tillr/shared';
import { Collapsible, Field, INPUT_CLASS, invalidProps, ToggleRow } from './fields';
import type { HiddenActionFields } from './formModel';
import type { ScheduleForm } from './useScheduleForm';

const LIMITS = [
  { field: 'minDuration', id: 'paced-min-duration', label: 'Min duration (min)', key: 'pacedMinDurationMin', byDefault: '10', prefix: 'min ', unit: 'm', min: 1, max: 720 },
  { field: 'maxDuration', id: 'paced-max-duration', label: 'Max duration (min)', key: 'pacedMaxDurationMin', byDefault: '45', prefix: 'max ', unit: 'm', min: 1, max: 720 },
  { field: 'grace', id: 'paced-grace-period', label: 'Grace period (min)', key: 'pacedGracePeriodMin', byDefault: '3', prefix: 'grace ', unit: 'm', min: 0.2, max: 30, step: 'any' },
  { field: 'maxConcurrent', id: 'paced-max-concurrent', label: 'Max concurrent', key: 'pacedMaxConcurrent', byDefault: '1', prefix: '', unit: ' at once', min: 1, max: 10 },
] as const;

const FLAGS = [
  { key: 'browserTools', label: 'Browser tools', short: 'browser tools' },
  { key: 'safeMode', label: 'Safe mode', short: 'safe mode' },
  { key: 'disableSkills', label: 'Disable skills', short: 'skills off' },
] as const;

const hasSession = (form: ScheduleForm) => form.work === 'issues' || form.work === 'prompt';
const hasBilling = (form: ScheduleForm) =>
  hasSession(form) && !form.isQuotaPaced && form.action.agent === 'native';

/** Non-default values hidden by the collapsed section. */
export function advancedSummary(form: ScheduleForm): string {
  const { action: a, trigger: t } = form;
  const parts: Array<string | false | undefined> = [
    form.missedPolicy === 'run_now' && 'run on startup',
  ];
  if (hasSession(form)) {
    parts.push(a.worktree && 'worktree');
    for (const flag of FLAGS) parts.push(a.hiddenFields[flag.key] && flag.short);
  }
  if (hasBilling(form) && a.hiddenFields.billingMode) {
    parts.push(a.hiddenFields.billingMode === 'api-key' ? 'API key billing' : 'local billing');
  }
  if (form.isQuotaPaced) {
    for (const l of LIMITS) {
      const value = t[l.key].trim();
      parts.push(value !== '' && value !== l.byDefault && `${l.prefix}${value}${l.unit}`);
    }
  }
  return parts.filter(Boolean).join(' · ');
}

export function AdvancedSection({ form }: { form: ScheduleForm }) {
  const { action: a, trigger: t, patchTrigger, patchAction } = form;
  const errorInside = ['missedPolicy', ...LIMITS.map((l) => l.field)].some((f) => form.errorFor(f));
  const setHidden = <K extends keyof HiddenActionFields>(key: K, value: HiddenActionFields[K]) =>
    form.setAction((prev) => {
      const { [key]: _removed, ...rest } = prev.hiddenFields;
      return { ...prev, hiddenFields: value ? { ...rest, [key]: value } : rest };
    });
  const missedError = form.errorFor('missedPolicy');

  return (
    <Collapsible
      title="5 Advanced"
      summary={advancedSummary(form) || 'defaults'}
      revealOn={errorInside && form.error}
    >
      {form.isQuotaPaced && (
        <div className="grid grid-cols-2 gap-2.5">
          {LIMITS.map((l) => {
            const error = form.errorFor(l.field);
            return (
              <Field key={l.id} id={l.id} label={l.label} error={error}>
                <input
                  id={l.id}
                  type="number"
                  min={l.min}
                  max={l.max}
                  step={'step' in l ? l.step : undefined}
                  value={t[l.key]}
                  onChange={(e) => patchTrigger({ [l.key]: e.target.value })}
                  className={INPUT_CLASS}
                  {...invalidProps(l.id, error)}
                />
              </Field>
            );
          })}
        </div>
      )}
      <Field id="schedule-missed-policy" label="Missed-run policy" error={missedError}>
        <select
          id="schedule-missed-policy"
          value={form.missedPolicy}
          onChange={(e) => form.setMissedPolicy(e.target.value as ScheduleMissedPolicy)}
          className={INPUT_CLASS}
          {...invalidProps('schedule-missed-policy', missedError)}
        >
          <option value="skip">Skip missed</option>
          <option value="run_now">Run immediately on startup</option>
        </select>
      </Field>
      {hasSession(form) && (
        <>
          <ToggleRow
            label="Use isolated git worktree"
            description="Run each session in its own branch/worktree to avoid conflicts."
            checked={Boolean(a.worktree)}
            onClick={() => patchAction({ worktree: !a.worktree })}
          />
          {FLAGS.map((flag) => (
            <ToggleRow
              key={flag.key}
              label={flag.label}
              checked={Boolean(a.hiddenFields[flag.key])}
              onClick={() => setHidden(flag.key, !a.hiddenFields[flag.key])}
            />
          ))}
        </>
      )}
      {hasBilling(form) && (
        <Field id="schedule-billing" label="Billing">
          <select
            id="schedule-billing"
            value={a.hiddenFields.billingMode ?? ''}
            onChange={(e) =>
              setHidden('billingMode', (e.target.value || undefined) as NativeBillingMode | undefined)
            }
            className={INPUT_CLASS}
          >
            <option value="">Default</option>
            <option value="api-key">API key</option>
            <option value="local">Local</option>
          </select>
        </Field>
      )}
    </Collapsible>
  );
}
