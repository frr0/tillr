import { useEffect, useState, type ReactNode } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  EffortLevel,
  ExtensionsResponse,
} from '@tillr/shared';
import { ChevronDown, ChevronRight, Globe } from 'lucide-react';
import { effortLabel } from '../effort';
import { BottomSheet } from './BottomSheet';
import { COMPACT_BUTTON } from './shapes';
import { ToggleSwitch } from './ToggleSwitch';
import type { SessionBrowser } from './useSessionBrowser';

export type LaunchPreset = 'full' | 'lite' | 'custom';
export type McpMode = 'default' | 'none' | 'custom';

export function derivePreset(opts: {
  /** OpenCode has no effort or safe mode, so those never affect its preset. */
  agent?: AgentType;
  effort?: EffortLevel;
  disableSkills: boolean;
  safeMode: boolean;
  mcpMode: McpMode;
}): LaunchPreset {
  if (opts.agent === 'opencode') {
    if (!opts.disableSkills && opts.mcpMode === 'default') return 'full';
    if (opts.disableSkills && opts.mcpMode === 'none') return 'lite';
    return 'custom';
  }
  if (opts.agent === 'native') {
    if (!opts.disableSkills && !opts.safeMode && opts.mcpMode === 'default') return 'full';
    if (opts.disableSkills && !opts.safeMode && opts.mcpMode === 'none') return 'lite';
    return 'custom';
  }
  if (!opts.effort && !opts.disableSkills && !opts.safeMode && opts.mcpMode === 'default') {
    return 'full';
  }
  if (
    opts.effort === 'low' &&
    opts.disableSkills &&
    !opts.safeMode &&
    opts.mcpMode === 'none'
  ) {
    return 'lite';
  }
  return 'custom';
}

export interface OptionsContentProps {
  /** 'new' also shows Claude Permission mode; Chrome shows for Claude in both modes. */
  mode: 'new' | 'active';
  agent: AgentType;
  /** True while a turn is running or a session mutation is in flight. */
  locked?: boolean;
  /** Effort can stay editable while the rest is locked; follows `locked` by default. */
  effortLocked?: boolean;
  error?: string | null;

  preset: LaunchPreset;
  onApplyPreset: (preset: 'full' | 'lite') => void;

  effort?: EffortLevel;
  efforts: EffortLevel[];
  /** `undefined` is Auto. */
  onSelectEffort: (effort: EffortLevel | undefined) => void;

  disableSkills: boolean;
  onToggleSkills: () => void;

  safeMode: boolean;
  onToggleSafeMode: () => void;
  worktree?: boolean;
  onToggleWorktree?: () => void;

  /** Claude active chat only. */
  chrome?: boolean;
  onToggleChrome?: () => void;

  /** Existing chats only: Browser grant, unrelated to Claude's Chrome flag. */
  browser?: SessionBrowser;

  /** Claude new chat only. */
  permissionMode?: ClaudePermissionMode;
  onSelectPermissionMode?: (mode: ClaudePermissionMode) => void;

  mcpMode: McpMode;
  selectedMcps: string[];
  onSelectMcpMode: (mode: 'default' | 'none') => void;
  onToggleMcp: (id: string) => void;

  /** Global extensions support (MCP servers list + collapsible Global defaults). */
  hasExtensions?: boolean;
  extensions: ExtensionsResponse | null;
  loadingExtensions?: boolean;
  extensionsError?: string | null;
  togglingExtId?: string | null;
  onToggleGlobalExtension?: (kind: 'mcp' | 'plugin', id: string, enabled: boolean) => void;

  /** Controlled expansion for the collapsible Global defaults section (collapsed by default). */
  globalExpanded?: boolean;
  onGlobalExpandedChange?: (expanded: boolean) => void;

  /** Supervisor section (verification after each turn), rendered last. */
  verification?: ReactNode;
  /** Status chips (billing mode, verification state) shown at the top. */
  summary?: ReactNode;
}

const pillClass = (active: boolean) =>
  `min-h-8 rounded-full px-3 py-1.5 text-[11px] font-medium border text-center transition-colors disabled:opacity-50 ${
    active
      ? 'bg-accent-soft border-strong text-primary'
      : 'border-default text-body hover:bg-elevated'
  }`;

const ROW = 'flex items-center justify-between gap-3 py-2.5';

/** One-of-few choice sitting at the right of its settings row. */
function Segmented<T extends string>({
  label,
  value,
  options,
  disabled,
  onSelect,
}: {
  label: string;
  value: T | null;
  options: ReadonlyArray<{ value: T; label: string }>;
  disabled?: boolean;
  onSelect: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap justify-end gap-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          disabled={disabled}
          onClick={() => onSelect(o.value)}
          className={pillClass(value === o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function BrowserGrantRow({ browser }: { browser: SessionBrowser }) {
  const { status, busy, error, setEnabled } = browser;
  const description = !status
    ? 'Status not available yet'
    : !status.available
      ? status.unavailableReason
      : status.connected
        ? 'Chrome connected'
        : 'Chrome not connected';

  return (
    <div className="py-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-body">Browser</p>
          <p className="mt-0.5 text-[11px] text-dim">{description}</p>
          {status?.approvalsRequired && (
            <p className="mt-0.5 text-[11px] text-body dot before:bg-warning">This chat runs with approvals.</p>
          )}
        </div>
        <ToggleSwitch
          checked={status?.enabled ?? false}
          label="Browser"
          disabled={busy || !status?.available}
          onClick={() => setEnabled(!status?.enabled)}
        />
      </div>
      {error && (
        <p role="alert" className="break-words text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export function OptionsContent({
  mode,
  agent,
  locked = false,
  effortLocked = locked,
  error,
  preset,
  onApplyPreset,
  effort,
  efforts,
  onSelectEffort,
  disableSkills,
  onToggleSkills,
  safeMode,
  onToggleSafeMode,
  worktree = false,
  onToggleWorktree,
  chrome = false,
  onToggleChrome,
  browser,
  permissionMode = 'auto',
  onSelectPermissionMode,
  mcpMode,
  selectedMcps,
  onSelectMcpMode,
  onToggleMcp,
  hasExtensions = false,
  extensions,
  loadingExtensions = false,
  extensionsError,
  togglingExtId = null,
  onToggleGlobalExtension,
  globalExpanded: controlledExpanded,
  onGlobalExpandedChange,
  verification,
  summary,
}: OptionsContentProps) {
  const [internalExpanded, setInternalExpanded] = useState(false);
  const globalExpanded = controlledExpanded ?? internalExpanded;
  const setGlobalExpanded = (next: boolean) => {
    setInternalExpanded(next);
    onGlobalExpandedChange?.(next);
  };

  // OpenCode supports skills and MCPs only: no effort, safe mode, plugins or permissions.
  const isOpencode = agent === 'opencode';
  // Native has no effort, Chrome or permission-mode presets, but keeps safe mode.
  const isNative = agent === 'native';
  const showEffort = !isOpencode && !isNative && agent !== 'copilot';
  const skillsEnabled = !disableSkills;
  // A stored level the current model no longer lists stays visible.
  const effortChoices = effort && !efforts.includes(effort) ? [...efforts, effort] : efforts;
  const showChrome = agent === 'claude' && Boolean(onToggleChrome);
  const showPermissionMode =
    mode === 'new' && agent === 'claude' && Boolean(onSelectPermissionMode);

  const mcps = extensions?.mcps ?? [];
  const plugins = extensions?.plugins ?? [];
  const mcpOn = mcps.filter((m) =>
    mcpMode === 'custom' ? selectedMcps.includes(m.id) : mcpMode === 'default' && m.enabled,
  ).length;
  const mcpCountLabel = `${mcps.length} MCP${mcps.length === 1 ? '' : 's'}`;
  const globalSummary = extensions
    ? isOpencode
      ? mcpCountLabel
      : `${plugins.length} ${plugins.length === 1 ? 'plugin' : 'plugins'} · ${mcpCountLabel}`
    : isOpencode
      ? 'MCPs'
      : 'Plugins & MCPs';

  return (
    <div className="space-y-2">
      {error && (
        <p role="alert" className="rounded-box border border-default px-3 py-2 text-xs text-body dot before:bg-danger">
          {error}
        </p>
      )}

      {summary}

      <div>
        {mode === 'new' && onToggleWorktree && (
          <div className={ROW}>
            <div className="min-w-0">
              <p className="text-xs font-medium text-body">Isolated worktree</p>
              <p className="mt-0.5 text-[11px] text-dim">Run this chat in a separate Git worktree.</p>
            </div>
            <ToggleSwitch checked={worktree} label="Isolated worktree" disabled={locked} onClick={onToggleWorktree} />
          </div>
        )}

        <div className={ROW}>
          <div className="min-w-0">
            <span className="text-xs font-medium text-body">Preset</span>
            {preset === 'custom' && <p className="text-[11px] text-dim">Custom</p>}
          </div>
          <Segmented
            label="Preset"
            value={preset === 'custom' ? null : preset}
            disabled={locked}
            onSelect={(v) => onApplyPreset(v)}
            options={[
              { value: 'full', label: 'Full' },
              { value: 'lite', label: 'Lite' },
            ]}
          />
        </div>

        {showEffort && efforts.length > 0 && (
          <div className={ROW}>
            <span className="text-xs font-medium text-body">Effort</span>
            <select
              aria-label="Effort"
              value={effort ?? ''}
              onChange={(e) => onSelectEffort((e.target.value || undefined) as EffortLevel | undefined)}
              disabled={effortLocked}
              className="field min-h-11 w-32 px-3 text-xs"
            >
              {[undefined, ...effortChoices].map((level) => (
                <option key={level ?? ''} value={level ?? ''}>
                  {effortLabel(level)}
                </option>
              ))}
            </select>
          </div>
        )}

        {!isOpencode && (
          <div className={ROW}>
            <span className="text-xs font-medium text-body">Safe mode</span>
            <ToggleSwitch checked={safeMode} label="Safe mode" disabled={locked} onClick={onToggleSafeMode} />
          </div>
        )}

        {showChrome && onToggleChrome && (
          <div className={ROW}>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-body">
                <Globe className="w-3.5 h-3.5 text-muted shrink-0" />
                <span>Chrome {chrome ? 'on' : 'off'}</span>
              </div>
              {chrome && (
                <p className="text-[11px] text-muted mt-0.5 dot before:bg-warning">Uses your logins</p>
              )}
            </div>
            <ToggleSwitch checked={chrome} label="Chrome" disabled={locked} onClick={onToggleChrome} />
          </div>
        )}

        {showPermissionMode && onSelectPermissionMode && (
          <div className={`${ROW} flex-wrap`}>
            <span className="text-xs font-medium text-body">Permission mode</span>
            <Segmented
              label="Permission mode"
              value={permissionMode}
              disabled={locked}
              onSelect={onSelectPermissionMode}
              options={(['auto', 'bypassPermissions', 'plan'] as const).map((pm) => ({
                value: pm,
                label: pm === 'bypassPermissions' ? 'bypass' : pm,
              }))}
            />
          </div>
        )}

        {browser && <BrowserGrantRow browser={browser} />}
      </div>

      <div className="border-t border-default">
        <div className={ROW}>
          <span className="text-xs font-medium text-body">Skills</span>
          <ToggleSwitch checked={skillsEnabled} label="Skills" disabled={locked} onClick={onToggleSkills} />
        </div>
      </div>

      <div className="border-t border-default">
        {/* Off is "none"; on covers both the daemon default and a per-chat selection. */}
        <div className={ROW}>
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-xs font-medium text-body">MCP servers</span>
            {(extensions || mcpMode === 'custom') && (
              <span className="text-[11px] text-dim">
                {extensions ? `${mcpOn} of ${mcps.length}` : `${selectedMcps.length} selected`}
                {mcpMode === 'custom' ? ' · custom' : ''}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {mcpMode === 'custom' && (
              <button
                type="button"
                aria-label="Reset MCP servers"
                disabled={locked}
                onClick={() => onSelectMcpMode('default')}
                className={`${COMPACT_BUTTON} my-0 border-default text-muted hover:bg-elevated`}
              >
                Reset
              </button>
            )}
            <ToggleSwitch
              checked={mcpMode !== 'none'}
              label="MCP servers"
              disabled={locked}
              onClick={() => onSelectMcpMode(mcpMode === 'none' ? 'default' : 'none')}
            />
          </div>
        </div>

        {hasExtensions && (
          <>
            {extensionsError && !extensions && (
              <p role="alert" className="text-xs text-danger">
                {extensionsError}
              </p>
            )}
            {loadingExtensions && !extensions ? (
              <p className="text-xs text-dim py-1">Loading MCP servers...</p>
            ) : extensions && mcps.length === 0 ? (
              <div className="py-1">
                <p className="text-xs text-dim">
                  {isOpencode ? 'No MCP servers configured in OpenCode' : 'No MCP servers configured'}
                </p>
                {isOpencode && (
                  <p className="text-[11px] text-dim mt-0.5">
                    Add one with: <code className="font-mono">opencode mcp add --global</code>
                  </p>
                )}
              </div>
            ) : mcps.length > 0 ? (
              <ul>
                {mcps.map((m) => {
                  const isSelected =
                    mcpMode === 'custom'
                      ? selectedMcps.includes(m.id)
                      : mcpMode === 'default'
                        ? m.enabled
                        : false;
                  // OpenCode cannot enable per chat what is disabled globally.
                  const globallyOff = isOpencode && !m.enabled;
                  const description = globallyOff
                    ? m.summary || 'Disabled globally'
                    : m.managed
                      ? 'tillr'
                      : '';
                  return (
                    <li key={m.id} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-body truncate">{m.name}</p>
                        {description && (
                          <p className="text-[11px] text-dim truncate">{description}</p>
                        )}
                      </div>
                      <ToggleSwitch
                        checked={isSelected && !globallyOff}
                        label={`MCP ${m.name}`}
                        disabled={locked || globallyOff}
                        onClick={() => onToggleMcp(m.id)}
                      />
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </>
        )}
      </div>

      {/* Collapsible Global defaults disclosure (collapsed by default) */}
      {hasExtensions && (
        <div className="border-t border-default pt-1">
          <button
            type="button"
            aria-expanded={globalExpanded}
            onClick={() => setGlobalExpanded(!globalExpanded)}
            className="row w-full min-h-11 flex items-center justify-between gap-2 py-2.5 text-left transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-body">
              {globalExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-muted shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-muted shrink-0" />
              )}
              <span>Global defaults</span>
            </span>
            <span className="text-[11px] text-dim shrink-0">{globalSummary}</span>
          </button>

          {globalExpanded && (
            <div className="pb-1 pt-1 space-y-3">
              {extensionsError && extensions && (
                <p role="alert" className="text-xs text-danger">
                  {extensionsError}
                </p>
              )}

              {loadingExtensions && !extensions ? (
                <p className="text-xs text-dim py-2 text-center">
                  Loading global defaults...
                </p>
              ) : extensions ? (
                <>
                  {!isOpencode && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-muted">Global Plugins</p>
                    {plugins.length === 0 ? (
                      <p className="text-xs text-dim">No plugins configured</p>
                    ) : (
                      <div className="divide-y divide-default">
                        {plugins.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 py-2"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-body truncate">
                                {item.name}
                              </p>
                              {item.summary && (
                                <p className="text-[11px] text-dim truncate">
                                  {item.summary}
                                </p>
                              )}
                            </div>
                            {onToggleGlobalExtension && (
                              <ToggleSwitch
                                checked={item.enabled}
                                label={`Global plugin ${item.name}`}
                                disabled={togglingExtId === `plugin:${item.id}`}
                                onClick={() =>
                                  onToggleGlobalExtension('plugin', item.id, !item.enabled)
                                }
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  )}

                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-muted">Global MCP Servers</p>
                    {mcps.length === 0 ? (
                      <p className="text-xs text-dim">No MCP servers configured</p>
                    ) : (
                      <div className="divide-y divide-default">
                        {mcps.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 py-2"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-body truncate">
                                {item.name}
                                {item.managed && (
                                  <span className="ml-1.5 text-[10px] text-dim">tillr</span>
                                )}
                              </p>
                              {item.summary && (
                                <p className="text-[11px] text-dim truncate">
                                  {item.summary}
                                </p>
                              )}
                            </div>
                            {onToggleGlobalExtension && !item.managed && (
                              <ToggleSwitch
                                checked={item.enabled}
                                label={`Global MCP ${item.name}`}
                                disabled={togglingExtId === `mcp:${item.id}`}
                                onClick={() =>
                                  onToggleGlobalExtension('mcp', item.id, !item.enabled)
                                }
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          )}
        </div>
      )}

      {verification}
    </div>
  );
}

export interface OptionsSheetProps extends Omit<OptionsContentProps, 'globalExpanded' | 'onGlobalExpandedChange'> {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
}

export function OptionsSheet({
  open,
  onClose,
  title,
  subtitle,
  ...contentProps
}: OptionsSheetProps) {
  const [globalExpanded, setGlobalExpanded] = useState(false);

  useEffect(() => {
    if (!open) setGlobalExpanded(false);
  }, [open]);

  const resolvedTitle = title ?? (contentProps.mode === 'new' ? 'Launch options' : 'Options');
  const resolvedSubtitle =
    subtitle ??
    (contentProps.mode === 'new'
      ? contentProps.agent === 'claude'
        ? 'Preset, tools, Chrome, MCPs, and Claude permissions'
        : contentProps.agent === 'opencode'
          ? 'Skills and MCPs'
          : contentProps.agent === 'native'
            ? 'Preset, skills, safe mode, and MCPs'
            : contentProps.agent === 'copilot'
              ? 'Preset, tools, and MCPs'
              : 'Preset, effort, tools, and MCPs'
      : contentProps.agent === 'claude'
        ? 'Effort, skills, safe mode, Chrome, and MCPs'
        : contentProps.agent === 'opencode'
          ? 'Skills and MCPs'
          : contentProps.agent === 'native' || contentProps.agent === 'copilot'
            ? 'Skills, safe mode, and MCPs'
            : 'Effort, skills, safe mode, and MCPs');

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={resolvedTitle}
      subtitle={resolvedSubtitle}
    >
      <OptionsContent
        {...contentProps}
        globalExpanded={globalExpanded}
        onGlobalExpandedChange={setGlobalExpanded}
      />
    </BottomSheet>
  );
}
