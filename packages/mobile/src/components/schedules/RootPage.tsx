import { useEffect, useRef } from 'react';
import { CalendarClock, ChevronRight, SlidersHorizontal, Zap } from 'lucide-react';
import { CARD_RADIUS } from '../shapes';
import { Field, INPUT_CLASS, invalidProps } from './fields';
import { actionLine, optionsLine, triggerLine } from './summaries';
import type { ScheduleForm } from './useScheduleForm';

const CARDS = [
  { page: 'trigger', label: 'Trigger', icon: CalendarClock, summary: triggerLine },
  { page: 'action', label: 'Action', icon: Zap, summary: actionLine },
  { page: 'options', label: 'Options', icon: SlidersHorizontal, summary: optionsLine },
] as const;

export function RootPage({ form }: { form: ScheduleForm }) {
  const nameError = form.errorFor('name');
  const alertRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alertRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [form.error]);
  return (
    <>
      {form.error && !form.error.field && (
        <div
          role="alert"
          ref={alertRef}
          className="rounded-md bg-red-500/10 border border-red-500/20 px-3.5 py-2.5 text-sm text-red-300"
        >
          {form.error.message}
        </div>
      )}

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

      <nav aria-label="Schedule sections" className="space-y-2.5">
        {CARDS.map(({ page, label, icon: Icon, summary }) => (
          <button
            key={page}
            type="button"
            onClick={() => form.setPage(page)}
            className={`w-full flex items-center justify-between gap-3 ${CARD_RADIUS} bg-surface-card hover:bg-[#222226] border border-white/[0.06] px-4 py-3.5 text-left active:scale-[0.99] transition-all`}
          >
            <span className="flex items-center gap-3 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-white/[0.08] text-zinc-200 flex items-center justify-center shrink-0">
                <Icon className="w-4 h-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[#f4f4f5] truncate">{label}</span>
                <span className="block text-xs text-zinc-500 truncate">{summary(form)}</span>
              </span>
            </span>
            <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
          </button>
        ))}
      </nav>
    </>
  );
}
