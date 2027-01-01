import { useEffect, useRef } from 'react';
import type { ProjectInfo } from '@tillr/shared';
import { AdvancedSection } from './AdvancedSection';
import { Field, INPUT_CLASS, invalidProps } from './fields';
import { ProjectSection } from './ProjectSection';
import { SafetySection } from './SafetySection';
import type { ScheduleForm } from './useScheduleForm';
import { WhenSection } from './WhenSection';
import { WorkSection } from './WorkSection';

/** The whole schedule form, shared by the create page and the Settings tab. */
export function ScheduleFields({
  form,
  projects,
  activeSessionId,
  activeSessionTitle,
}: {
  form: ScheduleForm;
  projects: ProjectInfo[];
  activeSessionId?: string | null;
  activeSessionTitle?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const nameError = form.errorFor('name');
  // A repeated error does not remount its message, so scroll to it from here too.
  useEffect(() => {
    ref.current?.querySelector('[data-field-error]')?.scrollIntoView?.({ block: 'nearest' });
  }, [form.error]);
  return (
    <div ref={ref} className="space-y-5">
      <Field id="schedule-name" label="Name" error={nameError}>
        <input
          id="schedule-name"
          type="text"
          value={form.name}
          onChange={(e) => form.setName(e.target.value)}
          placeholder="Morning PR triage"
          className={INPUT_CLASS}
          {...invalidProps('schedule-name', nameError)}
        />
      </Field>
      <ProjectSection form={form} projects={projects} />
      <WorkSection
        form={form}
        activeSessionId={activeSessionId}
        activeSessionTitle={activeSessionTitle}
      />
      <WhenSection form={form} />
      <SafetySection form={form} />
      <AdvancedSection form={form} />
    </div>
  );
}

/** Footer line for errors with no field of their own, and for what blocks saving. */
export function FormStatus({ form }: { form: ScheduleForm }) {
  return (
    <>
      {form.error && !form.error.field && (
        <p role="alert" className="w-full text-xs text-body dot before:bg-danger break-words">
          {form.error.message}
        </p>
      )}
      {form.repoMismatch && (
        <p className="w-full text-xs text-danger">
          Cannot save: the repository does not match the folder.
        </p>
      )}
    </>
  );
}
