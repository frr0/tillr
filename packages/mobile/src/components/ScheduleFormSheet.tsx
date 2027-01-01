import { X } from 'lucide-react';
import { FormBackButton, FormPages } from './schedules/FormPages';
import { FullPage } from './schedules/FullPage';
import { useScheduleForm, type ScheduleFormOptions } from './schedules/useScheduleForm';
import { SOLID_BUTTON, SECONDARY_BUTTON } from './browseShared';
import { CONTROL } from './shapes';

export type { ScheduleFormInitial } from './schedules/formModel';
export type ScheduleFormSheetProps = ScheduleFormOptions;

const ICON_BUTTON = `inline-flex shrink-0 items-center justify-center ${CONTROL} text-muted hover:bg-elevated hover:text-primary`;

export function ScheduleFormSheet(props: ScheduleFormSheetProps) {
  const form = useScheduleForm(props);
  const { open, onClose, editingJob } = props;
  if (!open) return null;

  const { page } = form;
  const title = editingJob ? 'Edit Schedule' : 'New Schedule';

  return (
    <FullPage
      label={title}
      viewKey={page}
      onDismiss={() => (page === 'root' ? onClose() : form.setPage('root'))}
      header={
        page === 'root' ? (
          <>
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-primary truncate">{title}</h2>
              <p className="text-xs text-muted">Run an agent prompt, shell command or orch automatically</p>
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className={ICON_BUTTON}>
              <X className="w-5 h-5" />
            </button>
          </>
        ) : (
          <FormBackButton form={form} />
        )
      }
      footer={
        <>
          <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type="button"
            disabled={form.submitting}
            onClick={() => void form.submit()}
            className={SOLID_BUTTON}
          >
            {form.submitting ? 'Saving...' : editingJob ? 'Save changes' : 'Create schedule'}
          </button>
        </>
      }
    >
      <FormPages
        form={form}
        projects={props.projects}
        activeSessionId={props.activeSessionId}
        activeSessionTitle={props.activeSessionTitle}
      />
    </FullPage>
  );
}
