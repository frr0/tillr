import { ArrowLeft } from 'lucide-react';
import type { ProjectInfo } from '@tillr/shared';
import { CONTROL } from '../shapes';
import { ActionPage } from './ActionPage';
import { OptionsPage } from './OptionsPage';
import { RootPage } from './RootPage';
import { TriggerPage } from './TriggerPage';
import type { ScheduleForm } from './useScheduleForm';

const PAGE_TITLES = { trigger: 'Trigger', action: 'Action', options: 'Options' } as const;

/** Returns from a form sub-page to the form root. */
export function FormBackButton({ form }: { form: ScheduleForm }) {
  if (form.page === 'root') return null;
  return (
    <button
      type="button"
      onClick={() => form.setPage('root')}
      aria-label="Back to schedule"
      className={`-ml-1.5 inline-flex items-center gap-2 px-1.5 ${CONTROL} text-primary hover:bg-elevated`}
    >
      <ArrowLeft className="w-5 h-5 text-body" />
      <span className="text-lg font-semibold">{PAGE_TITLES[form.page]}</span>
    </button>
  );
}

export function FormPages({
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
  const { page } = form;
  return (
    <>
      {page === 'root' && <RootPage form={form} />}
      {page === 'trigger' && <TriggerPage form={form} />}
      {page === 'action' && (
        <ActionPage
          form={form}
          projects={projects}
          activeSessionId={activeSessionId}
          activeSessionTitle={activeSessionTitle}
        />
      )}
      {page === 'options' && <OptionsPage form={form} />}
    </>
  );
}
