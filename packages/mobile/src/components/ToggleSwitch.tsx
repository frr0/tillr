export function ToggleSwitch({
  checked,
  label,
  disabled,
  onClick,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative inline-flex h-[22px] w-10 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
        checked ? 'bg-accent' : 'bg-accent-soft ring-1 ring-inset ring-(--border-color-strong)'
      }`}
    >
      <span
        className={`inline-block h-[18px] w-[18px] rounded-full transition-transform ${
          checked ? 'translate-x-[20px] bg-on-accent' : 'translate-x-[2px] bg-(--text-color-muted)'
        }`}
      />
    </button>
  );
}
