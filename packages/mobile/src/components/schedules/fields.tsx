import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Folder } from 'lucide-react';
import type { ProjectInfo } from '@tillr/shared';
import { FIELD, FIELD_BOX, tabClass } from '../shapes';
import { ToggleSwitch } from '../ToggleSwitch';

export const INPUT_CLASS = `w-full ${FIELD}`;
export const TEXTAREA_CLASS = `w-full ${FIELD_BOX}`;
export const LABEL_CLASS = 'block text-xs font-medium text-body';
export const EYEBROW_CLASS = 'text-[11px] font-medium uppercase tracking-wider text-muted';
export const HINT_CLASS = 'text-[11px] text-dim';

export function errorId(id: string): string {
  return `${id}-error`;
}

/** Attributes marking a control as invalid when `error` is set. */
export function invalidProps(id: string, error?: string) {
  return error ? { 'aria-invalid': true, 'aria-describedby': errorId(id) } : {};
}

export function FieldError({ id, error }: { id: string; error?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  // Only when the message appears: typing must not keep scrolling back to it.
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  if (!error) return null;
  return (
    <p
      id={errorId(id)}
      role="alert"
      ref={ref}
      className="text-xs text-danger"
    >
      {error}
    </p>
  );
}

export function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline gap-1.5">
        <label htmlFor={id} className={LABEL_CLASS}>
          {label}
        </label>
        {hint && <span className={HINT_CLASS}>{hint}</span>}
      </div>
      {children}
      <FieldError id={id} error={error} />
    </div>
  );
}

export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 border-t border-default pt-4">
      <h3 className={EYEBROW_CLASS}>{title}</h3>
      {children}
    </section>
  );
}

/** Switch with its text; the whole row is the tap target. */
export function ToggleRow({
  label,
  description,
  text = label,
  checked,
  onClick,
}: {
  label: string;
  text?: string;
  description?: string;
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3">
      <span className="min-w-0">
        <span className="block text-xs font-medium text-body">{text}</span>
        {description && <span className={`block ${HINT_CLASS}`}>{description}</span>}
      </span>
      <ToggleSwitch checked={checked} label={label} onClick={onClick} />
    </label>
  );
}

/** Like ChoiceList, with 44 px rows and per-option disabling. */
export function OptionList<T extends string>({
  label,
  value,
  options,
  onSelect,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  onSelect: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="divide-y divide-default">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={o.disabled}
          onClick={() => onSelect(o.value)}
          className="flex min-h-11 w-full items-center justify-between gap-3 text-left text-sm text-body disabled:opacity-40"
        >
          <span className="min-w-0 truncate">{o.label}</span>
          {value === o.value && <Check className="w-4 h-4 text-primary shrink-0" />}
        </button>
      ))}
    </div>
  );
}

/** Section with a header that shows or hides its content. `revealOn` opens it when set. */
export function Collapsible({
  title,
  summary,
  defaultOpen = false,
  revealOn,
  label,
  children,
}: {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  revealOn?: unknown;
  label?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen || Boolean(revealOn));
  const contentId = useId();

  useEffect(() => {
    if (revealOn) setOpen(true);
  }, [revealOn]);

  return (
    <section aria-label={label} className="border-t border-default pt-1">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => setOpen((v) => !v)}
          className="flex min-h-11 w-full items-center justify-between gap-3 text-left"
        >
          <span className={`min-w-0 ${EYEBROW_CLASS}`}>{title}</span>
          <span className="flex min-w-0 items-center gap-2">
            {summary && !open && <span className={`truncate ${HINT_CLASS}`}>{summary}</span>}
            {open ? (
              <ChevronDown className="w-4 h-4 shrink-0 text-dim" />
            ) : (
              <ChevronRight className="w-4 h-4 shrink-0 text-dim" />
            )}
          </span>
        </button>
      </h3>
      {open && (
        <div id={contentId} className="space-y-3 pb-1">
          {children}
        </div>
      )}
    </section>
  );
}

export function ProjectFolderField({
  id,
  label,
  value,
  projects,
  required,
  error,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  projects: ProjectInfo[];
  required?: boolean;
  error?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} label={label} error={error}>
      {projects.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pb-0.5">
          {projects.slice(0, 6).map((p) => (
            <button
              key={p.path}
              type="button"
              aria-pressed={value === p.path}
              onClick={() => onChange(p.path)}
              className={`${tabClass(value === p.path)} inline-flex items-center gap-1.5`}
            >
              <Folder className="w-3.5 h-3.5 text-muted" />
              <span>{p.name}</span>
            </button>
          ))}
        </div>
      )}
      <input
        id={id}
        type="text"
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="/path/to/project"
        className={INPUT_CLASS}
        {...invalidProps(id, error)}
      />
    </Field>
  );
}
