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
      className={`inline-flex items-center gap-2 rounded-full pl-2.5 pr-1 py-1 text-[11px] font-medium border transition-colors disabled:opacity-50 shrink-0 ${
        checked
          ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
          : 'bg-[#17171a] border-white/[0.08] text-zinc-400 hover:text-zinc-200'
      }`}
    >
      <span>{checked ? 'On' : 'Off'}</span>
      <span
        className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
          checked ? 'bg-emerald-400/85' : 'bg-zinc-600'
        }`}
      >
        <span
          className={`inline-block h-3 w-3 rounded-full transition-transform ${
            checked ? 'translate-x-3.5 bg-[#0a0a0b]' : 'translate-x-0.5 bg-white'
          }`}
        />
      </span>
    </button>
  );
}
