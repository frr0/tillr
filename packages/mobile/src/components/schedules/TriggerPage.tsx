import { useEffect, useState } from 'react';
import type { EffortLevel, QuotaBucketId } from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, visibleModels } from '@tillr/shared';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import {
  addMinutesLocalInput,
  agentForQuotaBucket,
  CRON_PRESETS,
  DAY_NIGHT_WINDOWS,
  INTERVAL_PRESETS,
  QUOTA_BUCKET_OPTIONS,
  tomorrowAtLocalInput,
} from '../../schedules/scheduleFormat';
import { CONTROL, tabClass } from '../shapes';
import {
  Collapsible,
  Field,
  FieldError,
  Group,
  HINT_CLASS,
  INPUT_CLASS,
  invalidProps,
  OptionList,
  ToggleRow,
} from './fields';
import { PACED_EFFORT_OPTIONS, windowsToDrafts, type PacedWindowDraft } from './formModel';
import type { ScheduleForm } from './useScheduleForm';

export function TriggerPage({ form }: { form: ScheduleForm }) {
  const { triggerTab } = form.trigger;
  return (
    <>
      <OptionList
        label="Trigger type"
        value={triggerTab}
        options={[
          { value: 'quota_ready', label: 'Quota reset' },
          { value: 'at', label: 'One-shot' },
          { value: 'recurring', label: 'Recurring' },
          { value: 'quota_paced', label: 'Quota paced' },
        ]}
        onSelect={form.selectTriggerTab}
      />
      {triggerTab === 'quota_ready' && <QuotaReadyFields form={form} />}
      {triggerTab === 'at' && <OneShotFields form={form} />}
      {triggerTab === 'recurring' && <RecurringFields form={form} />}
      {triggerTab === 'quota_paced' && <PacedFields form={form} />}
    </>
  );
}

function QuotaReadyFields({ form }: { form: ScheduleForm }) {
  const { trigger: t, patchTrigger } = form;
  const pctError = form.errorFor('minPct');
  return (
    <Group title="Quota">
      <Field id="schedule-bucket" label="Quota bucket">
        <select
          id="schedule-bucket"
          value={t.bucket}
          onChange={(e) => patchTrigger({ bucket: e.target.value as QuotaBucketId })}
          className={INPUT_CLASS}
        >
          {QUOTA_BUCKET_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </Field>

      <Field id="schedule-min-five-hour" label="Minimum 5h quota remaining (%)" error={pctError}>
        <input
          id="schedule-min-five-hour"
          type="number"
          min={0}
          max={100}
          value={t.minFiveHourPct}
          onChange={(e) => patchTrigger({ minFiveHourPct: e.target.value })}
          placeholder="20"
          className={INPUT_CLASS}
          {...invalidProps('schedule-min-five-hour', pctError)}
        />
      </Field>

      <ToggleRow
        label="Require weekly quota available"
        description="Wait if the 7-day limit is exhausted."
        checked={t.requireWeeklyAvailable !== false}
        onClick={() => patchTrigger({ requireWeeklyAvailable: !(t.requireWeeklyAvailable !== false) })}
      />
      <ToggleRow
        label="Wait for reset"
        description="When off, runs as soon as quota meets the threshold; when on, waits for the next reset window."
        checked={t.waitForReset !== false}
        onClick={() => patchTrigger({ waitForReset: !(t.waitForReset !== false) })}
      />
    </Group>
  );
}

function OneShotFields({ form }: { form: ScheduleForm }) {
  const { trigger: t, patchTrigger } = form;
  const error = form.errorFor('runAt');
  const presets = [
    { label: '+30m', value: () => addMinutesLocalInput(30) },
    { label: '+2h', value: () => addMinutesLocalInput(120) },
    { label: 'Tomorrow 09:00', value: () => tomorrowAtLocalInput(9, 0) },
  ];
  return (
    <Group title="When">
      <div className="flex flex-wrap gap-1.5">
        {presets.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => patchTrigger({ runAtLocal: p.value() })}
            className={tabClass(false)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <Field id="schedule-run-at" label="Date & time" error={error}>
        <input
          id="schedule-run-at"
          type="datetime-local"
          value={t.runAtLocal}
          onChange={(e) => patchTrigger({ runAtLocal: e.target.value })}
          className={INPUT_CLASS}
          {...invalidProps('schedule-run-at', error)}
        />
      </Field>
    </Group>
  );
}

function RecurringFields({ form }: { form: ScheduleForm }) {
  const { trigger: t, patchTrigger } = form;
  const intervalError = form.errorFor('interval');
  const cronError = form.errorFor('cron');
  return (
    <Group title="Repeat">
      <div className="grid grid-cols-2 gap-1.5">
        {(['interval', 'cron'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={t.recurringMode === mode}
            onClick={() => patchTrigger({ recurringMode: mode })}
            className={tabClass(t.recurringMode === mode)}
          >
            {mode === 'interval' ? 'Interval' : 'Cron'}
          </button>
        ))}
      </div>

      {t.recurringMode === 'interval' ? (
        <>
          <div className="flex flex-wrap gap-1.5">
            {INTERVAL_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => patchTrigger({ intervalMinutes: String(preset.minutes) })}
                className={tabClass(Number(t.intervalMinutes) === preset.minutes)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <Field id="schedule-interval-min" label="Every (minutes)" error={intervalError}>
            <input
              id="schedule-interval-min"
              type="number"
              min={1}
              value={t.intervalMinutes}
              onChange={(e) => patchTrigger({ intervalMinutes: e.target.value })}
              className={INPUT_CLASS}
              {...invalidProps('schedule-interval-min', intervalError)}
            />
          </Field>
        </>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5">
            {CRON_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => patchTrigger({ cronExpression: preset.expression })}
                className={tabClass(t.cronExpression.trim() === preset.expression)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <Field id="schedule-cron" label="Cron expression (5 fields)" error={cronError}>
            <input
              id="schedule-cron"
              type="text"
              value={t.cronExpression}
              onChange={(e) => patchTrigger({ cronExpression: e.target.value })}
              placeholder="30 8 * * *"
              className={`${INPUT_CLASS} font-mono`}
              {...invalidProps('schedule-cron', cronError)}
            />
          </Field>
          <Field id="schedule-timezone" label="Timezone (IANA)" hint="optional">
            <input
              id="schedule-timezone"
              type="text"
              value={t.cronTimezone}
              onChange={(e) => patchTrigger({ cronTimezone: e.target.value })}
              placeholder="Europe/Rome"
              className={INPUT_CLASS}
            />
          </Field>
        </>
      )}
    </Group>
  );
}

function PacedFields({ form }: { form: ScheduleForm }) {
  const { trigger: t, patchTrigger } = form;
  const limitError = ['minDuration', 'maxDuration', 'grace', 'maxConcurrent'].some((f) => form.errorFor(f));
  const limits = [
    { field: 'minDuration', id: 'paced-min-duration', label: 'Min duration (min)', key: 'pacedMinDurationMin', min: 1, max: 720 },
    { field: 'maxDuration', id: 'paced-max-duration', label: 'Max duration (min)', key: 'pacedMaxDurationMin', min: 1, max: 720 },
    { field: 'grace', id: 'paced-grace-period', label: 'Grace period (min)', key: 'pacedGracePeriodMin', min: 0.2, max: 30, step: 'any' },
    { field: 'maxConcurrent', id: 'paced-max-concurrent', label: 'Max concurrent', key: 'pacedMaxConcurrent', min: 1, max: 10 },
  ] as const;

  return (
    <>
      {form.isOrch ? (
        <p className="border-t border-white/[0.06] pt-4 text-[11px] text-zinc-400">
          Orch uses the worker configured in the repository. Quota pacing only decides when to start
          it.
        </p>
      ) : (
        <BucketFields form={form} />
      )}

      <WindowFields form={form} />

      <Collapsible
        title="Limits"
        summary={`${t.pacedMinDurationMin}–${t.pacedMaxDurationMin} min · grace ${t.pacedGracePeriodMin} · max ${t.pacedMaxConcurrent}`}
        revealOn={limitError && form.error}
      >
        <div className="grid grid-cols-2 gap-2.5">
          {limits.map((l) => {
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
      </Collapsible>
    </>
  );
}

function BucketFields({ form }: { form: ScheduleForm }) {
  const groupError = form.errorFor('buckets');
  return (
    <Group title="Buckets">
      <p className={HINT_CLASS}>Lower priority number = preferred</p>
      <div
        role="group"
        aria-label="Buckets"
        className="divide-y divide-white/[0.05]"
        {...invalidProps('paced-buckets', groupError)}
      >
        {form.trigger.pacedBuckets.map((entry) => {
          const bucketModels = visibleModels(
            form.modelsByAgent[agentForQuotaBucket(entry.bucket)],
            entry.model,
          );
          const datalistId = `paced-model-${entry.bucket.replace(/[^a-z0-9]/gi, '-')}`;
          const prioId = `paced-prio-${entry.bucket}`;
          const modelId = `paced-model-input-${entry.bucket}`;
          const prioError = form.errorFor(`prio:${entry.bucket}`);
          const modelError = form.errorFor(`model:${entry.bucket}`);
          return (
            <div key={entry.bucket} className="py-1">
              <ToggleRow
                label={`Enable ${entry.bucket} bucket`}
                text={entry.bucket}
                checked={entry.enabled}
                onClick={() => form.updatePacedBucket(entry.bucket, { enabled: !entry.enabled })}
              />
              {/* A disabled bucket is still validated: show its fields when one is wrong. */}
              {(entry.enabled || prioError || modelError) && (
                <div className="grid grid-cols-2 gap-2 pb-2">
                  <Field id={prioId} label="Priority" error={prioError}>
                    <input
                      id={prioId}
                      type="number"
                      min={1}
                      max={100}
                      value={entry.priority}
                      aria-label={`${entry.bucket} priority`}
                      onChange={(e) => form.updatePacedBucket(entry.bucket, { priority: e.target.value })}
                      className={`${INPUT_CLASS} tabular-nums`}
                      {...invalidProps(prioId, prioError)}
                    />
                  </Field>
                  <Field id={`paced-effort-${entry.bucket}`} label="Effort">
                    <select
                      id={`paced-effort-${entry.bucket}`}
                      value={entry.effort}
                      aria-label={`${entry.bucket} effort`}
                      onChange={(e) =>
                        form.updatePacedBucket(entry.bucket, { effort: e.target.value as EffortLevel | '' })
                      }
                      className={INPUT_CLASS}
                    >
                      <option value="">auto</option>
                      {PACED_EFFORT_OPTIONS.map((lv) => (
                        <option key={lv} value={lv}>
                          {lv}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <div className="col-span-2">
                    <Field id={modelId} label="Model (optional)" error={modelError}>
                      <input
                        id={modelId}
                        type="text"
                        list={bucketModels.length > 0 ? datalistId : undefined}
                        value={entry.model}
                        aria-label={`${entry.bucket} model`}
                        onChange={(e) => form.updatePacedBucket(entry.bucket, { model: e.target.value })}
                        placeholder={DEFAULT_MODEL_TITLE}
                        className={INPUT_CLASS}
                        {...invalidProps(modelId, modelError)}
                      />
                      {bucketModels.length > 0 && (
                        <datalist id={datalistId}>
                          {bucketModels.map((m) => (
                            <option key={m.value} value={m.value}>
                              {m.label}
                            </option>
                          ))}
                        </datalist>
                      )}
                    </Field>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <FieldError id="paced-buckets" error={groupError} />
    </Group>
  );
}

function WindowFields({ form }: { form: ScheduleForm }) {
  const { trigger: t, patchTrigger } = form;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const errorField = form.error?.field;

  useEffect(() => {
    const id = errorField?.startsWith('window:') ? errorField.split(':')[1] : undefined;
    if (id) setExpanded((prev) => ({ ...prev, [id]: true }));
  }, [form.error, errorField]);

  return (
    <Group title="Time windows">
      <Field id="paced-timezone" label="Timezone (IANA)" hint="optional">
        <input
          id="paced-timezone"
          type="text"
          value={t.pacedTimezone}
          onChange={(e) => patchTrigger({ pacedTimezone: e.target.value })}
          placeholder="UTC"
          className={INPUT_CLASS}
        />
      </Field>

      {t.pacedWindows.length === 0 ? (
        <p className={HINT_CLASS}>
          No time windows configured. Use Preset: Day/Night or add a custom window.
        </p>
      ) : (
        <ul className="divide-y divide-white/[0.05]">
          {t.pacedWindows.map((w, idx) => (
            <li key={w.id}>
              <button
                type="button"
                aria-expanded={Boolean(expanded[w.id])}
                onClick={() => setExpanded((prev) => ({ ...prev, [w.id]: !prev[w.id] }))}
                className="flex min-h-11 w-full items-center justify-between gap-3 text-left"
              >
                <span className="min-w-0 truncate text-sm text-zinc-200">
                  {w.name.trim() || `Window ${idx + 1}`}
                  <span className="ml-2 text-xs text-zinc-500 tabular-nums">
                    {w.startTime}–{w.endTime} · ≥{w.minFiveHourPct}%
                  </span>
                </span>
                {expanded[w.id] ? (
                  <ChevronDown className="w-4 h-4 shrink-0 text-zinc-500" />
                ) : (
                  <ChevronRight className="w-4 h-4 shrink-0 text-zinc-500" />
                )}
              </button>
              {expanded[w.id] && <WindowEditor form={form} window={w} index={idx} />}
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => patchTrigger({ pacedWindows: windowsToDrafts(DAY_NIGHT_WINDOWS) })}
          className={tabClass(false)}
        >
          Preset: Day/Night
        </button>
        <button
          type="button"
          onClick={() => {
            const id = form.addPacedWindow();
            setExpanded((prev) => ({ ...prev, [id]: true }));
          }}
          className={`${tabClass(false)} inline-flex items-center gap-1`}
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add window</span>
        </button>
      </div>
    </Group>
  );
}

function WindowEditor({
  form,
  window: w,
  index,
}: {
  form: ScheduleForm;
  window: PacedWindowDraft;
  index: number;
}) {
  const n = index + 1;
  const update = (patch: Partial<PacedWindowDraft>) => form.updatePacedWindow(w.id, patch);
  const inputs = [
    { part: 'start', label: 'Start', aria: 'start', key: 'startTime', type: 'time' },
    { part: 'end', label: 'End', aria: 'end', key: 'endTime', type: 'time' },
    { part: 'pct', label: 'Min 5h %', aria: 'min 5h %', key: 'minFiveHourPct', type: 'number' },
  ] as const;
  return (
    <div className="space-y-2.5 pb-3">
      <Field id={`window-${w.id}-name`} label="Name">
        <input
          id={`window-${w.id}-name`}
          type="text"
          value={w.name}
          aria-label={`Window ${n} name`}
          onChange={(e) => update({ name: e.target.value })}
          placeholder="Window name"
          className={INPUT_CLASS}
        />
      </Field>
      <div className="grid grid-cols-3 gap-2">
        {inputs.map((input) => {
          const id = `window-${w.id}-${input.part}`;
          const error = form.errorFor(`window:${w.id}:${input.part}`);
          return (
            <Field key={input.part} id={id} label={input.label} error={error}>
              <input
                id={id}
                type={input.type}
                min={input.type === 'number' ? 0 : undefined}
                max={input.type === 'number' ? 100 : undefined}
                value={w[input.key]}
                aria-label={`Window ${n} ${input.aria}`}
                onChange={(e) => update({ [input.key]: e.target.value })}
                className={`${INPUT_CLASS} tabular-nums`}
                {...invalidProps(id, error)}
              />
            </Field>
          );
        })}
      </div>
      <ToggleRow
        label={`Window ${n} allow run`}
        text="Allow run"
        checked={w.allowRun}
        onClick={() => update({ allowRun: !w.allowRun })}
      />
      <ToggleRow
        label={`Window ${n} drain expiring`}
        text="Drain expiring"
        checked={w.allowExpiringSurplus}
        onClick={() => update({ allowExpiringSurplus: !w.allowExpiringSurplus })}
      />
      <button
        type="button"
        aria-label={`Remove window ${w.name.trim() || n}`}
        onClick={() => form.removePacedWindow(w.id)}
        className={`inline-flex items-center gap-1.5 ${CONTROL} px-3 text-xs text-red-300 hover:bg-red-500/10`}
      >
        <Trash2 className="w-3.5 h-3.5" />
        Remove window
      </button>
    </div>
  );
}
