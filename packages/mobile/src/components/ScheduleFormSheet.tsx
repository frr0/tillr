import { useState } from 'react';
import { X } from 'lucide-react';
import { DiscardDialog } from './schedules/DiscardDialog';
import { FullPage } from './schedules/FullPage';
import { FormStatus, ScheduleFields } from './schedules/ScheduleFields';
import { useScheduleForm, type ScheduleFormOptions } from './schedules/useScheduleForm';
import { SOLID_BUTTON, SECONDARY_BUTTON } from './browseShared';
import { CONTROL } from './shapes';

export type { ScheduleFormInitial } from './schedules/formModel';
export type ScheduleFormSheetProps = ScheduleFormOptions;

const ICON_BUTTON = `inline-flex shrink-0 items-center justify-center ${CONTROL} text-muted hover:bg-elevated hover:text-primary`;

export function ScheduleFormSheet(props: ScheduleFormSheetProps) {
  const form = useScheduleForm(props);
  const { open, onClose, editingJob } = props;
  const [confirming, setConfirming] = useState(false);
  if (!open) return null;

  // Saving closes through `onClose` directly; only the user leaving asks first.
  const requestClose = () => (form.dirty ? setConfirming(true) : onClose());

  const title = editingJob ? 'Edit Schedule' : 'New Schedule';

  return (
    <>
    <FullPage
      label={title}
      onDismiss={requestClose}
      header={
        <>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-primary truncate">{title}</h2>
            <p className="text-xs text-muted">Run an agent prompt, shell command or orch automatically</p>
          </div>
          <button type="button" onClick={requestClose} aria-label="Close" className={ICON_BUTTON}>
            <X className="w-5 h-5" />
          </button>
        </>
      }
      footer={
        <>
          <FormStatus form={form} />
          <button type="button" onClick={requestClose} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type="button"
            disabled={form.submitting || Boolean(form.repoMismatch)}
            onClick={() => void form.submit()}
            className={SOLID_BUTTON}
          >
            {form.submitting ? 'Saving...' : editingJob ? 'Save changes' : 'Create schedule'}
          </button>
        </>
      }
    >
      <ScheduleFields
        form={form}
        projects={props.projects}
        activeSessionId={props.activeSessionId}
        activeSessionTitle={props.activeSessionTitle}
      />
    </FullPage>
    {confirming && (
      <DiscardDialog
        onKeep={() => setConfirming(false)}
        onDiscard={() => {
          setConfirming(false);
          onClose();
        }}
      />
    )}
    </>
  );
}
