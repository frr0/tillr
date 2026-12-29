import { ArrowLeft, X } from 'lucide-react';
import { ActionPage } from './schedules/ActionPage';
import { FullPage } from './schedules/FullPage';
import { OptionsPage } from './schedules/OptionsPage';
import { RootPage } from './schedules/RootPage';
import { TriggerPage } from './schedules/TriggerPage';
import { useScheduleForm, type ScheduleFormOptions } from './schedules/useScheduleForm';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './browseShared';
import { CONTROL } from './shapes';

export type { ScheduleFormInitial } from './schedules/formModel';
export type ScheduleFormSheetProps = ScheduleFormOptions;

const PAGE_TITLES = { trigger: 'Trigger', action: 'Action', options: 'Options' } as const;
const ICON_BUTTON = `inline-flex shrink-0 items-center justify-center ${CONTROL} text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100`;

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
              <h2 className="text-lg font-semibold text-[#f4f4f5] truncate">{title}</h2>
              <p className="text-xs text-zinc-400">Run an agent prompt, shell command or orch automatically</p>
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className={ICON_BUTTON}>
              <X className="w-5 h-5" />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => form.setPage('root')}
            aria-label="Back to schedule"
            className={`-ml-1.5 inline-flex items-center gap-2 px-1.5 ${CONTROL} text-[#f4f4f5] hover:bg-white/[0.06]`}
          >
            <ArrowLeft className="w-5 h-5 text-zinc-300" />
            <span className="text-lg font-semibold">{PAGE_TITLES[page]}</span>
          </button>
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
            className={PRIMARY_BUTTON}
          >
            {form.submitting ? 'Saving...' : editingJob ? 'Save changes' : 'Create schedule'}
          </button>
        </>
      }
    >
      {page === 'root' && <RootPage form={form} />}
      {page === 'trigger' && <TriggerPage form={form} />}
      {page === 'action' && (
        <ActionPage
          form={form}
          projects={props.projects}
          activeSessionId={props.activeSessionId}
          activeSessionTitle={props.activeSessionTitle}
        />
      )}
      {page === 'options' && <OptionsPage form={form} />}
    </FullPage>
  );
}
