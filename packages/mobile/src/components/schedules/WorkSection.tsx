import type { AgentType, EffortLevel } from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription } from '@tillr/shared';
import { AGENT_ORDER, agentMeta } from '../../agents';
import { tabClass } from '../shapes';
import {
  ChipGroup,
  Collapsible,
  Field,
  FieldError,
  HINT_CLASS,
  INPUT_CLASS,
  invalidProps,
  LABEL_CLASS,
  Section,
  TEXTAREA_CLASS,
  ToggleRow,
} from './fields';
import { MAX_ORCH_ISSUES, MIN_ORCH_ISSUES } from './formModel';
import type { ScheduleForm } from './useScheduleForm';

export interface WorkSectionProps {
  form: ScheduleForm;
  activeSessionId?: string | null;
  activeSessionTitle?: string;
}

export function WorkSection(props: WorkSectionProps) {
  const { form } = props;
  return (
    <Section title="2 Work">
      <ChipGroup
        label="Work"
        value={form.work}
        options={[
          { value: 'issues', label: 'Issues and PRs' },
          { value: 'prompt', label: 'Prompt' },
          { value: 'follow_up', label: 'Follow-up' },
          { value: 'shell', label: 'Shell' },
          { value: 'orch', label: 'Orch' },
        ]}
        onSelect={form.setWork}
      />
      {form.work === 'issues' && <IssueFields form={form} />}
      {form.work === 'prompt' && <PromptFields form={form} />}
      {form.work === 'follow_up' && <FollowUpFields {...props} />}
      {form.work === 'shell' && <ShellFields form={form} />}
      {form.work === 'orch' && <OrchFields form={form} />}
    </Section>
  );
}

function OrchFields({ form }: { form: ScheduleForm }) {
  const { maxIssues } = form.action;
  const step = (delta: number) =>
    form.setAction((prev) => ({
      ...prev,
      maxIssues: Math.min(MAX_ORCH_ISSUES, Math.max(MIN_ORCH_ISSUES, prev.maxIssues + delta)),
    }));
  return (
    <>
      <div className="space-y-1.5">
        <p className={LABEL_CLASS}>Max issues / run</p>
        <div role="group" aria-label="Max issues / run" className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Decrease max issues"
            disabled={maxIssues <= MIN_ORCH_ISSUES}
            onClick={() => step(-1)}
            className={tabClass(false)}
          >
            −
          </button>
          <output aria-label="Max issues value" className="min-w-10 text-center text-sm tabular-nums text-primary">
            {maxIssues}
          </output>
          <button
            type="button"
            aria-label="Increase max issues"
            disabled={maxIssues >= MAX_ORCH_ISSUES}
            onClick={() => step(1)}
            className={tabClass(false)}
          >
            +
          </button>
        </div>
        <p className={HINT_CLASS}>
          Runs <code className="font-mono">orch run --max {maxIssues}</code> using{' '}
          <code className="font-mono">.agents/orchestrator.toml</code> from origin&apos;s default branch.
        </p>
        <FieldError id="schedule-max-issues" error={form.errorFor('maxIssues')} />
      </div>
    </>
  );
}

function PromptField({ form, worker }: { form: ScheduleForm; worker?: boolean }) {
  const { action: a, patchAction } = form;
  const promptError = form.errorFor('prompt');
  return (
        <Field
          id="schedule-prompt"
          label={worker ? 'Extra instructions (optional)' : 'Prompt'}
          error={promptError}
        >
          <textarea
            id="schedule-prompt"
            rows={4}
            value={a.prompt}
            onChange={(e) => patchAction({ prompt: e.target.value })}
            placeholder={
              worker
                ? 'Optional extra guidance appended to the picked issue prompt...'
                : 'Check open pull requests and summarize failing checks...'
            }
            className={`${TEXTAREA_CLASS} py-2 resize-y`}
            {...invalidProps('schedule-prompt', promptError)}
          />
        </Field>
  );
}

function PromptFields({ form }: { form: ScheduleForm }) {
  const { action: a, patchAction, modelOptions, availableEfforts } = form;
  return (
    <>
        {form.isQuotaPaced ? (
          <p className="text-[11px] text-muted italic">Agent is chosen dynamically by the quota planner</p>
        ) : (
          <>
            <Field id="schedule-agent" label="Agent">
              <select
                id="schedule-agent"
                value={a.agent}
                onChange={(e) => {
                  const nextAgent = e.target.value as AgentType;
                  form.setAction((prev) => {
                    const { billingMode, ...rest } = prev.hiddenFields;
                    const dropBilling = nextAgent !== 'native' && billingMode !== undefined;
                    return {
                      ...prev,
                      agent: nextAgent,
                      model: '',
                      effort: '',
                      hiddenFields: dropBilling ? rest : prev.hiddenFields,
                    };
                  });
                }}
                className={INPUT_CLASS}
              >
                {AGENT_ORDER.map((id) => (
                  <option key={id} value={id}>
                    {agentMeta(id).label}
                  </option>
                ))}
              </select>
            </Field>

            <Field id="schedule-model" label="Model (optional)">
              <input
                id="schedule-model"
                type="text"
                list="schedule-model-options"
                value={a.model}
                onChange={(e) => patchAction({ model: e.target.value })}
                placeholder={DEFAULT_MODEL_TITLE}
                className={INPUT_CLASS}
              />
              {!a.model.trim() && (
                <p className="text-xs text-dim">{defaultModelDescription(form.modelsByAgent[a.agent])}</p>
              )}
              {modelOptions.length > 0 && (
                <datalist id="schedule-model-options">
                  {modelOptions.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </datalist>
              )}
            </Field>

            {availableEfforts.length > 0 && (
              <Field id="schedule-effort" label="Effort (optional)">
                <select
                  id="schedule-effort"
                  value={a.effort}
                  onChange={(e) => patchAction({ effort: e.target.value as EffortLevel | '' })}
                  className={INPUT_CLASS}
                >
                  <option value="">Default</option>
                  {availableEfforts.map((lv) => (
                    <option key={lv} value={lv}>
                      {lv}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </>
        )}

      <PromptField form={form} />
    </>
  );
}

function IssueFields({ form }: { form: ScheduleForm }) {
  const { action: a, patchAction } = form;
  const filters = [
    { id: 'iw-include-labels', label: 'Include labels', key: 'iwIncludeLabels', placeholder: 'bug, ready' },
    { id: 'iw-exclude-labels', label: 'Exclude labels', key: 'iwExcludeLabels', placeholder: 'wontfix, blocked' },
    { id: 'iw-exclude-keywords', label: 'Exclude keywords', key: 'iwExcludeKeywords', placeholder: 'manual, refactor' },
    { id: 'iw-exclude-numbers', label: 'Exclude issue #', key: 'iwExcludeNumbers', placeholder: '12, 42' },
  ] as const;
  const active = filters.filter((f) => a[f.key].trim()).length;

  const sources = [
    { label: 'Issues', key: 'iwIssues' },
    { label: 'Dependabot PRs', key: 'iwPrDependabot' },
    { label: 'My PRs', key: 'iwPrOwn' },
    { label: "Others' PRs", key: 'iwPrOthers' },
  ] as const;
  return (
    <>
      <div role="group" aria-label="Sources">
        {sources.map((source) => (
          <ToggleRow
            key={source.key}
            label={source.label}
            checked={a[source.key]}
            onClick={() => patchAction({ [source.key]: !a[source.key] })}
          />
        ))}
        <FieldError id="iw-sources" error={form.errorFor('sources')} />
      </div>
      {(a.iwPrDependabot || a.iwPrOwn) && (
        <ToggleRow
          label="Merge when checks pass"
          description="Never applies to others' pull requests."
          checked={a.iwPrAutoMerge}
          onClick={() => patchAction({ iwPrAutoMerge: !a.iwPrAutoMerge })}
        />
      )}

      <PromptField form={form} worker />

      <Field id="iw-order" label="Order">
        <select
          id="iw-order"
          value={a.iwOrder}
          onChange={(e) => patchAction({ iwOrder: e.target.value as 'oldest' | 'newest' })}
          className={INPUT_CLASS}
        >
          <option value="oldest">Oldest</option>
          <option value="newest">Newest</option>
        </select>
      </Field>
      <ToggleRow
        label="Skip issues with open PR"
        checked={a.iwSkipWithOpenPr}
        onClick={() => patchAction({ iwSkipWithOpenPr: !a.iwSkipWithOpenPr })}
      />
      <Collapsible
        title="Filters"
        summary={active > 0 ? `${active} set` : 'none'}
        revealOn={form.errorFor('filters') && form.error}
      >
        {filters.map((f) => (
          <Field key={f.id} id={f.id} label={f.label}>
            <input
              id={f.id}
              type="text"
              value={a[f.key]}
              onChange={(e) => patchAction({ [f.key]: e.target.value })}
              placeholder={f.placeholder}
              className={INPUT_CLASS}
            />
          </Field>
        ))}
        <FieldError id="iw-filters" error={form.errorFor('filters')} />
      </Collapsible>
    </>
  );
}

function FollowUpFields({ form, activeSessionId, activeSessionTitle }: WorkSectionProps) {
  const { action: a, patchAction } = form;
  const sessionError = form.errorFor('sessionId');
  const promptError = form.errorFor('prompt');
  const usingActive = a.followUpSessionId === activeSessionId;
  return (
    <>
      <Field id="schedule-session-id" label="Target session ID" error={sessionError}>
        <input
          id="schedule-session-id"
          type="text"
          value={a.followUpSessionId}
          onChange={(e) => patchAction({ followUpSessionId: e.target.value })}
          placeholder="Active session ID"
          className={`${INPUT_CLASS} font-mono`}
          {...invalidProps('schedule-session-id', sessionError)}
        />
        <p className={HINT_CLASS}>Enter an active live session ID (not a saved conversation history ID).</p>
        {activeSessionId && (
          <button
            type="button"
            aria-pressed={usingActive}
            onClick={() => patchAction({ followUpSessionId: activeSessionId })}
            className={`flex w-full items-center justify-between gap-2 min-h-11 min-w-11 rounded-field border px-3 text-left text-xs ${
              usingActive
                ? 'border-strong bg-accent-soft text-primary'
                : 'border-default text-muted hover:bg-elevated'
            }`}
          >
            <span className="truncate">Use current session: {activeSessionTitle || activeSessionId}</span>
            <span className="text-[10px] font-mono text-dim shrink-0">{activeSessionId.slice(0, 12)}</span>
          </button>
        )}
      </Field>

      <Field id="schedule-followup-prompt" label="Follow-up prompt" error={promptError}>
        <textarea
          id="schedule-followup-prompt"
          rows={4}
          value={a.prompt}
          onChange={(e) => patchAction({ prompt: e.target.value })}
          placeholder="Continue from where we left off..."
          className={`${TEXTAREA_CLASS} py-2 resize-y`}
          {...invalidProps('schedule-followup-prompt', promptError)}
        />
      </Field>
    </>
  );
}

function ShellFields({ form }: { form: ScheduleForm }) {
  const { action: a, patchAction } = form;
  const commandError = form.errorFor('command');
  const timeoutError = form.errorFor('timeout');
  return (
    <>
      <Field id="schedule-shell-cmd" label="Command" error={commandError}>
        <input
          id="schedule-shell-cmd"
          type="text"
          value={a.shellCommand}
          onChange={(e) => patchAction({ shellCommand: e.target.value })}
          placeholder="npm test"
          className={`${INPUT_CLASS} font-mono`}
          {...invalidProps('schedule-shell-cmd', commandError)}
        />
      </Field>
      <Field id="schedule-shell-timeout" label="Timeout (seconds)" error={timeoutError}>
        <input
          id="schedule-shell-timeout"
          type="number"
          min={1}
          max={1800}
          value={a.shellTimeoutSec}
          onChange={(e) => patchAction({ shellTimeoutSec: e.target.value })}
          className={INPUT_CLASS}
          {...invalidProps('schedule-shell-timeout', timeoutError)}
        />
      </Field>
    </>
  );
}
