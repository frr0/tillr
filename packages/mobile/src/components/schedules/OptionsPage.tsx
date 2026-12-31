import type { ClaudePermissionMode, ScheduleMissedPolicy } from '@tillr/shared';
import { AlertTriangle } from 'lucide-react';
import { Field, Group, INPUT_CLASS, ToggleRow } from './fields';
import type { ScheduleForm } from './useScheduleForm';

export function OptionsPage({ form }: { form: ScheduleForm }) {
  const { action: a, patchAction } = form;
  const missedPolicyField = (
    <Field id="schedule-missed-policy" label="Missed-run policy">
      <select
        id="schedule-missed-policy"
        value={form.missedPolicy}
        onChange={(e) => form.setMissedPolicy(e.target.value as ScheduleMissedPolicy)}
        className={INPUT_CLASS}
      >
        <option value="skip">Skip missed</option>
        <option value="run_now">Run immediately on startup</option>
      </select>
    </Field>
  );
  const externalGithubToggle = (
    <ToggleRow
      label="Ask before touching others' GitHub issues and PRs"
      description="Needs your approval first. Claude and native agents are also blocked at run time; other agents only get instructions."
      checked={a.requireApprovalForExternalGithub}
      onClick={() =>
        patchAction({ requireApprovalForExternalGithub: !a.requireApprovalForExternalGithub })
      }
    />
  );
  return (
    <>
      {/* A group divider only makes sense with a second group to separate from. */}
      {form.isSession ? <Group title="Schedule">{missedPolicyField}</Group> : missedPolicyField}

      {form.isSession && (
        <Group title="Session">
          <Field id="schedule-permission-mode" label="Permission mode">
            <select
              id="schedule-permission-mode"
              value={a.permissionMode}
              onChange={(e) => patchAction({ permissionMode: e.target.value as ClaudePermissionMode })}
              className={INPUT_CLASS}
            >
              <option value="auto">Auto (default)</option>
              <option value="bypassPermissions">Bypass permissions</option>
              <option value="plan">Plan (read-only)</option>
            </select>
            {a.permissionMode === 'auto' && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-box bg-surface border border-default px-3 py-2 text-[11px] leading-snug text-body"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-warning" />
                <span>
                  Unattended scheduled runs in auto mode may block waiting for approval when an action
                  needs confirmation. Use bypass only for trusted prompts, or plan for read-only runs.
                </span>
              </div>
            )}
          </Field>
          <ToggleRow
            label="Use isolated git worktree"
            description="Run each session in its own branch/worktree to avoid conflicts."
            checked={Boolean(a.worktree)}
            onClick={() => patchAction({ worktree: !a.worktree })}
          />
          {externalGithubToggle}
        </Group>
      )}

      {!form.isSession && a.actionTab === 'follow_up' && externalGithubToggle}
      {form.isOrch && (
        <p className="text-[11px] text-muted">
          Not supported by orch schedules: it can work on issues opened by anyone.
        </p>
      )}
    </>
  );
}
