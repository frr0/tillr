import { folderName } from '../projectName';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentType,
  ProjectVerifySettings,
  SessionSupervisorSettings,
  VerifyCheck,
} from '@tillr/shared';
import { ChevronDown, ChevronRight, ChevronUp, Loader2, ShieldCheck, X } from 'lucide-react';
import { BottomSheet } from './BottomSheet';
import { ToggleSwitch } from './ToggleSwitch';
import type { LiveVerification } from './VerificationCard';

export const DEFAULT_SUPERVISOR: SessionSupervisorSettings = {
  enabled: false,
  maxRetries: 3,
  quotaThresholdPct: 15,
};

export const MAX_CHECKS = 20;
export const MAX_COMMAND_LENGTH = 1000;
const RETRY_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const QUOTA_OPTIONS = [5, 10, 15, 20, 30, 50];

/** Project verification config API (a subset of TillrClient). */
export interface VerifyApi {
  getProjectVerify: (path: string) => Promise<ProjectVerifySettings>;
  putProjectVerify: (
    path: string,
    settings: { checks: VerifyCheck[]; defaultEnabled: boolean },
  ) => Promise<ProjectVerifySettings>;
}

export function projectNameFromPath(path: string | undefined): string {
  return path === undefined ? 'project' : folderName(path);
}

export function enabledCommands(verify: ProjectVerifySettings | null): string[] {
  return verify?.checks.filter((c) => c.enabled).map((c) => c.command) ?? [];
}

/**
 * Loads the project's verification settings while `active` and a path is known.
 * `verify` always belongs to `path`: it is cleared when the path changes and late
 * responses for an earlier path are ignored.
 */
export function useProjectVerify(api: VerifyApi | undefined, path: string | undefined, active: boolean) {
  const [state, setState] = useState<{ path?: string; verify: ProjectVerifySettings | null; error: string | null }>({
    verify: null,
    error: null,
  });
  const [reloadSeq, setReloadSeq] = useState(0);
  // Callers often pass a fresh object each render; only its presence matters.
  const apiRef = useRef(api);
  apiRef.current = api;
  const hasApi = Boolean(api);

  useEffect(() => {
    setState({ path, verify: null, error: null });
    const current = apiRef.current;
    if (!active || !current || !path) return;
    let cancelled = false;
    current
      .getProjectVerify(path)
      .then((res) => {
        if (!cancelled) setState({ path, verify: res, error: null });
      })
      .catch((err: Error) => {
        if (!cancelled) setState({ path, verify: null, error: err.message || 'Failed to load verification checks' });
      });
    return () => {
      cancelled = true;
    };
  }, [active, hasApi, path, reloadSeq]);

  const current = state.path === path;
  const verify = current ? state.verify : null;
  const error = current ? state.error : null;
  return {
    verify,
    error,
    loading: Boolean(active && api && path) && !verify && !error,
    setVerify: (next: ProjectVerifySettings) => setState({ path, verify: next, error: null }),
    reload: () => setReloadSeq((n) => n + 1),
  };
}

// ---------------------------------------------------------------------------
// Chip
// ---------------------------------------------------------------------------

const PHASE_STYLE: Record<LiveVerification['phase'], string> = {
  running: 'text-amber-300 bg-amber-500/10 ring-1 ring-amber-400/25',
  passed: 'text-emerald-300 bg-emerald-500/10 ring-1 ring-emerald-400/25',
  failed: 'text-red-300 bg-red-500/10 ring-1 ring-red-400/25',
  gave_up: 'text-amber-300 bg-amber-500/10 ring-1 ring-amber-400/25',
};

export function VerifyChip({ live, onClick }: { live: LiveVerification | null; onClick?: () => void }) {
  const phase = live?.phase;
  const counter = live
    ? ` ${Math.min(live.attempt + 1, Math.max(live.maxRetries, 1))}/${live.maxRetries}`
    : '';
  const phaseText = phase === 'gave_up' ? 'gave up' : phase;
  const label = live ? `Verification: ${phaseText}${counter}` : 'Verification on';
  const className = `rounded-full h-9 inline-flex items-center gap-1 px-2 text-xs font-medium shrink-0 transition-colors ${
    phase ? PHASE_STYLE[phase] : 'text-zinc-300'
  }${onClick ? ' hover:text-zinc-100 hover:bg-white/[0.06]' : ''}`;
  const content = (
    <>
      {phase === 'running' ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
      ) : (
        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
      )}
      <span className="whitespace-nowrap">Verify{counter}</span>
    </>
  );
  // Without a handler this is a plain status indicator, not a button.
  if (!onClick) {
    return (
      <span role="img" aria-label={label} title={label} data-verify-phase={phase ?? 'idle'} className={className}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-verify-phase={phase ?? 'idle'}
      className={className}
    >
      {content}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Options section
// ---------------------------------------------------------------------------

export interface SupervisorSectionProps {
  agent: AgentType;
  projectPath?: string;
  api?: VerifyApi;
  verify: ProjectVerifySettings | null;
  verifyError?: string | null;
  /** True while the project's checks are loading. */
  verifyLoading?: boolean;
  onVerifyRetry?: () => void;
  onVerifyChange: (verify: ProjectVerifySettings) => void;
  value: SessionSupervisorSettings;
  onChange: (changes: Partial<SessionSupervisorSettings>) => void;
  /** Disables the controls while a change is being saved. */
  busy?: boolean;
  error?: string | null;
  /** Shown next to `error` when the session settings failed to load. */
  onRetryLoad?: () => void;
}

const selectClass =
  'min-h-10 rounded-lg bg-[#17171a] border border-white/[0.08] px-2 text-xs text-zinc-100 disabled:opacity-50';

export function SupervisorSection({
  agent,
  projectPath,
  api,
  verify,
  verifyError,
  verifyLoading = false,
  onVerifyRetry,
  onVerifyChange,
  value,
  onChange,
  busy = false,
  error,
  onRetryLoad,
}: SupervisorSectionProps) {
  const [editing, setEditing] = useState(false);
  // The editor snapshots `verify`: close it whenever the loaded settings go away.
  const hasVerify = Boolean(verify);
  useEffect(() => {
    if (!hasVerify) setEditing(false);
  }, [hasVerify, projectPath]);
  if (!api || !projectPath) return null;

  const commands = enabledCommands(verify);
  const hasChecks = commands.length > 0;
  const projectName = projectNameFromPath(projectPath);
  const quotaApplies = agent === 'claude' || agent === 'agy';
  const quotaOptions = QUOTA_OPTIONS.includes(value.quotaThresholdPct)
    ? QUOTA_OPTIONS
    : [...QUOTA_OPTIONS, value.quotaThresholdPct].sort((a, b) => a - b);
  const retryOptions = RETRY_OPTIONS.includes(value.maxRetries)
    ? RETRY_OPTIONS
    : [...RETRY_OPTIONS, value.maxRetries].sort((a, b) => a - b);

  return (
    <div
      data-testid="supervisor-section"
      className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]"
    >
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 min-h-[44px]">
        <div className="min-w-0">
          <p className="text-xs font-medium text-zinc-200">Verification after each turn</p>
          <p className="mt-0.5 text-[10px] text-zinc-500">
            Run your checks when a turn changes files, and retry on failure.
          </p>
        </div>
        {hasChecks ? (
          <ToggleSwitch
            checked={value.enabled}
            label="Verification after each turn"
            disabled={busy}
            onClick={() => onChange({ enabled: !value.enabled })}
          />
        ) : (
          <div className="flex items-center gap-2 shrink-0">
            <ToggleSwitch
              checked={false}
              label="Verification after each turn"
              disabled
              onClick={() => undefined}
            />
          </div>
        )}
      </div>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs text-red-300">
          <span>{error}</span>
          {onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="shrink-0 min-h-10 px-3 rounded-lg text-xs font-medium text-accent-soft hover:bg-white/[0.06]"
            >
              Retry
            </button>
          )}
        </div>
      )}
      {verifyError && (
        <div role="alert" className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs text-red-300">
          <span>{verifyError}</span>
          {onVerifyRetry && (
            <button
              type="button"
              onClick={onVerifyRetry}
              className="shrink-0 min-h-10 px-3 rounded-lg text-xs font-medium text-accent-soft hover:bg-white/[0.06]"
            >
              Retry
            </button>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 min-h-[44px]">
        <div className="min-w-0">
          <p className="text-xs font-medium text-zinc-200">Checks (project: {projectName})</p>
          <p className="mt-0.5 text-[11px] text-zinc-500 truncate" data-testid="supervisor-commands">
            {verifyLoading ? 'Loading…' : hasChecks ? commands.join(' · ') : verify ? 'No checks configured' : '—'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setEditing(true)}
          disabled={!verify}
          aria-label={hasChecks ? 'Edit verification checks' : 'Configure checks'}
          className="shrink-0 inline-flex items-center gap-0.5 min-h-10 px-2 rounded-lg text-xs font-medium text-accent-soft hover:bg-white/[0.06] disabled:opacity-40"
        >
          {hasChecks ? 'Edit' : 'Configure checks'}
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
        <label htmlFor="supervisor-max-retries" className="text-xs font-medium text-zinc-200">
          Max retries
        </label>
        <select
          id="supervisor-max-retries"
          aria-label="Max retries"
          value={value.maxRetries}
          disabled={busy}
          onChange={(e) => onChange({ maxRetries: Number(e.target.value) })}
          className={selectClass}
        >
          {retryOptions.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </div>

      <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
        <label htmlFor="supervisor-quota" className="text-xs font-medium text-zinc-200">
          Stop when 5h quota below
        </label>
        {quotaApplies ? (
          <select
            id="supervisor-quota"
            aria-label="Stop when 5h quota below"
            value={value.quotaThresholdPct}
            disabled={busy}
            onChange={(e) => onChange({ quotaThresholdPct: Number(e.target.value) })}
            className={selectClass}
          >
            {quotaOptions.map((n) => (
              <option key={n} value={n}>
                {n}%
              </option>
            ))}
          </select>
        ) : (
          <span className="text-[11px] text-zinc-500">Only for Claude and agy</span>
        )}
      </div>

      {editing && verify &&
        createPortal(
          <VerifyChecksSheet
            api={api}
            projectPath={projectPath}
            verify={verify}
            onClose={() => setEditing(false)}
            onSaved={(next) => {
              onVerifyChange(next);
              setEditing(false);
            }}
          />,
          document.body,
        )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Checks editor (stacked sheet)
// ---------------------------------------------------------------------------

interface EditorItem extends VerifyCheck {
  suggested: boolean;
}

function buildItems(verify: ProjectVerifySettings | null): EditorItem[] {
  const saved = verify?.checks ?? [];
  const savedCommands = new Set(saved.map((c) => c.command));
  const items: EditorItem[] = [
    ...saved.map((c) => ({ command: c.command, enabled: c.enabled, suggested: false })),
    ...(verify?.suggestions ?? [])
      .filter((s) => !savedCommands.has(s.command))
      .map((s) => ({ command: s.command, enabled: s.enabled, suggested: true })),
  ];
  return items.slice(0, MAX_CHECKS);
}

export function validateNewCommand(raw: string, items: { command: string }[]): string | null {
  const command = raw.trim();
  if (!command) return 'Enter a command';
  if (command.length > MAX_COMMAND_LENGTH) return `Command is longer than ${MAX_COMMAND_LENGTH} characters`;
  if (items.length >= MAX_CHECKS) return `At most ${MAX_CHECKS} checks`;
  if (items.some((i) => i.command === command)) return 'This command is already in the list';
  return null;
}

export function VerifyChecksSheet({
  api,
  projectPath,
  verify,
  onClose,
  onSaved,
}: {
  api: VerifyApi;
  projectPath: string;
  verify: ProjectVerifySettings | null;
  onClose: () => void;
  onSaved: (verify: ProjectVerifySettings) => void;
}) {
  const [items, setItems] = useState<EditorItem[]>(() => buildItems(verify));
  const [defaultEnabled, setDefaultEnabled] = useState(verify?.defaultEnabled ?? false);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const projectName = projectNameFromPath(projectPath);

  const move = (index: number, delta: -1 | 1) => {
    setItems((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const addCommand = () => {
    const problem = validateNewCommand(draft, items);
    if (problem) {
      setDraftError(problem);
      return;
    }
    setItems((prev) => [...prev, { command: draft.trim(), enabled: true, suggested: false }]);
    setDraft('');
    setDraftError(null);
  };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await api.putProjectVerify(projectPath, {
        checks: items.map(({ command, enabled }) => ({ command, enabled })),
        defaultEnabled,
      });
      onSaved(saved);
    } catch (err) {
      setSaveError((err as Error).message || 'Failed to save checks');
    } finally {
      setSaving(false);
    }
  };

  const iconButton =
    'w-10 h-10 inline-flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-30';

  return (
    <BottomSheet
      open
      onClose={onClose}
      title={`Verification checks · ${projectName}`}
      footer={
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 px-4 rounded-lg text-sm text-zinc-300 hover:bg-white/[0.06]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="min-h-10 px-4 rounded-lg text-sm font-medium bg-accent/25 text-accent-soft ring-1 ring-accent/40 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        {saveError && (
          <div role="alert" className="rounded-xl bg-red-500/12 border border-red-500/25 px-3 py-2 text-xs text-red-300">
            {saveError}
          </div>
        )}

        {items.length === 0 && <p className="text-xs text-zinc-500">No checks yet. Add a command below.</p>}

        <ul className="space-y-1" aria-label="Checks">
          {items.map((item, i) => (
            <li key={item.command} className="flex items-center gap-1 rounded-lg bg-[#0a0a0b] border border-white/[0.06] pl-2">
              <input
                type="checkbox"
                checked={item.enabled}
                aria-label={`Enable ${item.command}`}
                onChange={() =>
                  setItems((prev) => prev.map((p, j) => (j === i ? { ...p, enabled: !p.enabled } : p)))
                }
                className="w-5 h-5 shrink-0 accent-accent"
              />
              <span className="min-w-0 flex-1 px-1 py-2 text-xs text-zinc-100 font-mono break-all">
                {item.command}
                {item.suggested && <span className="ml-1.5 font-sans text-[10px] text-zinc-500">(suggested)</span>}
              </span>
              <button
                type="button"
                className={iconButton}
                aria-label={`Move ${item.command} up`}
                disabled={i === 0}
                onClick={() => move(i, -1)}
              >
                <ChevronUp className="w-4 h-4" />
              </button>
              <button
                type="button"
                className={iconButton}
                aria-label={`Move ${item.command} down`}
                disabled={i === items.length - 1}
                onClick={() => move(i, 1)}
              >
                <ChevronDown className="w-4 h-4" />
              </button>
              <button
                type="button"
                className={iconButton}
                aria-label={`Remove ${item.command}`}
                onClick={() => setItems((prev) => prev.filter((_, j) => j !== i))}
              >
                <X className="w-4 h-4" />
              </button>
            </li>
          ))}
        </ul>

        <div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setDraftError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addCommand();
                }
              }}
              placeholder="cargo test"
              aria-label="New check command"
              className="min-h-10 min-w-0 flex-1 rounded-lg bg-[#0a0a0b] border border-white/[0.08] px-3 text-xs font-mono text-zinc-100 placeholder:text-zinc-600"
            />
            <button
              type="button"
              onClick={addCommand}
              className="shrink-0 min-h-10 px-3 rounded-lg text-xs font-medium text-accent-soft hover:bg-white/[0.06]"
            >
              + Add command
            </button>
          </div>
          {draftError && (
            <p role="alert" className="mt-1 text-xs text-red-300">
              {draftError}
            </p>
          )}
        </div>

        <label className="flex items-center gap-2 min-h-10 text-xs text-zinc-200">
          <input
            type="checkbox"
            checked={defaultEnabled}
            onChange={(e) => setDefaultEnabled(e.target.checked)}
            className="w-5 h-5 accent-accent"
          />
          Enable by default for new chats
        </label>
      </div>
    </BottomSheet>
  );
}
