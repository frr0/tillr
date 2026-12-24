import { useEffect, useState, type ReactNode } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  EffortLevel,
  ExtensionsResponse,
} from '@tillr/shared';
import { Check, ChevronDown, ChevronRight, Globe } from 'lucide-react';
import { effortLabel } from '../effort';
import { BottomSheet } from './BottomSheet';
import { ToggleSwitch } from './ToggleSwitch';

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
  error?: string | null;

  preset: LaunchPreset;
  onApplyPreset: (preset: 'full' | 'lite') => void;

  effort?: EffortLevel;
  efforts: EffortLevel[];
  onCycleEffort: () => void;

  disableSkills: boolean;
  onToggleSkills: () => void;

  safeMode: boolean;
  onToggleSafeMode: () => void;
  worktree?: boolean;
  onToggleWorktree?: () => void;

  /** Claude active chat only. */
  chrome?: boolean;
  onToggleChrome?: () => void;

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
  `px-3 py-1.5 rounded-full text-[11px] font-medium border text-center transition-colors disabled:opacity-50 ${
    active
      ? 'bg-violet-500/15 border-violet-400/35 text-violet-200'
      : 'bg-[#17171a] border-white/[0.08] text-zinc-300 hover:text-zinc-100'
  }`;

const segmentClass = (active: boolean) =>
  `px-3 py-1 rounded-full text-[11px] font-medium transition-colors disabled:opacity-50 ${
    active
      ? 'bg-violet-500/20 text-violet-200 ring-1 ring-violet-400/35'
      : 'text-zinc-400 hover:text-zinc-200'
  }`;

export function OptionsContent({
  mode,
  agent,
  locked = false,
  error,
  preset,
  onApplyPreset,
  effort,
  efforts,
  onCycleEffort,
  disableSkills,
  onToggleSkills,
  safeMode,
  onToggleSafeMode,
  worktree = false,
  onToggleWorktree,
  chrome = false,
  onToggleChrome,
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
  const effortText = effortLabel(effort);
  const showChrome = agent === 'claude' && Boolean(onToggleChrome);
  const showPermissionMode =
    mode === 'new' && agent === 'claude' && Boolean(onSelectPermissionMode);

  const mcps = extensions?.mcps ?? [];
  const plugins = extensions?.plugins ?? [];
  const mcpCountLabel = `${mcps.length} MCP${mcps.length === 1 ? '' : 's'}`;
  const globalSummary = extensions
    ? isOpencode
      ? mcpCountLabel
      : `${plugins.length} ${plugins.length === 1 ? 'plugin' : 'plugins'} · ${mcpCountLabel}`
    : isOpencode
      ? 'MCPs'
      : 'Plugins & MCPs';

  return (
    <div className="space-y-3.5">
      {error && (
        <div
          role="alert"
          className="rounded-xl bg-red-500/12 border border-red-500/25 px-3 py-2 text-xs text-red-300"
        >
          {error}
        </div>
      )}

      {summary}

      {mode === 'new' && onToggleWorktree && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#111113] px-3 py-2.5">
          <div>
            <p className="text-xs font-medium text-zinc-200">Isolated worktree</p>
            <p className="mt-0.5 text-[10px] text-zinc-500">Run this chat in a separate Git worktree.</p>
          </div>
          <ToggleSwitch checked={worktree} label="Isolated worktree" disabled={locked} onClick={onToggleWorktree} />
        </div>
      )}

      {/* Preset row: Full | Lite + conditional Custom badge */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-zinc-400">Preset</span>
        <div className="flex items-center gap-2">
          {preset === 'custom' && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-violet-500/15 border border-violet-400/35 text-violet-200">
              Custom
            </span>
          )}
          <div
            role="group"
            aria-label="Preset"
            className="inline-flex items-center p-0.5 rounded-full bg-[#0a0a0b] border border-white/[0.08]"
          >
            <button
              type="button"
              aria-pressed={preset === 'full'}
              disabled={locked}
              onClick={() => onApplyPreset('full')}
              className={segmentClass(preset === 'full')}
            >
              Full
            </button>
            <button
              type="button"
              aria-pressed={preset === 'lite'}
              disabled={locked}
              onClick={() => onApplyPreset('lite')}
              className={segmentClass(preset === 'lite')}
            >
              Lite
            </button>
          </div>
        </div>
      </div>

      {/* Chat controls (no duplicate MCP pill) */}
      <div className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
        {showEffort && efforts.length > 0 && (
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <span className="text-xs font-medium text-zinc-200">Effort</span>
          <button
            type="button"
            onClick={onCycleEffort}
            disabled={locked || efforts.length === 0}
            aria-label={`Effort: ${effortText}`}
            className={pillClass(Boolean(effort))}
          >
            {effortText}
          </button>
        </div>
        )}

        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <span className="text-xs font-medium text-zinc-200">Skills</span>
          <ToggleSwitch
            checked={skillsEnabled}
            label="Skills"
            disabled={locked}
            onClick={onToggleSkills}
          />
        </div>

        {!isOpencode && (
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <span className="text-xs font-medium text-zinc-200">Safe mode</span>
          <ToggleSwitch
            checked={safeMode}
            label="Safe mode"
            disabled={locked}
            onClick={onToggleSafeMode}
          />
        </div>
        )}

        {showChrome && onToggleChrome && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                <Globe className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                <span>Chrome {chrome ? 'on' : 'off'}</span>
              </div>
              {chrome && (
                <p className="text-[11px] text-amber-300 mt-0.5">Uses your logins</p>
              )}
            </div>
            <ToggleSwitch
              checked={chrome}
              label="Chrome"
              disabled={locked}
              onClick={onToggleChrome}
            />
          </div>
        )}

        {showPermissionMode && onSelectPermissionMode && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <span className="text-xs font-medium text-zinc-200 shrink-0">Permission mode</span>
            <div
              role="group"
              aria-label="Permission mode"
              className="inline-flex items-center p-0.5 rounded-full bg-[#17171a] border border-white/[0.08]"
            >
              {(['auto', 'bypassPermissions', 'plan'] as const).map((pm) => (
                <button
                  key={pm}
                  type="button"
                  aria-pressed={permissionMode === pm}
                  disabled={locked}
                  onClick={() => onSelectPermissionMode(pm)}
                  className={segmentClass(permissionMode === pm)}
                >
                  {pm === 'bypassPermissions' ? 'bypass' : pm}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Single MCPs section */}
      <div className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-zinc-200">MCPs</span>
            {mcpMode === 'custom' && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-white/[0.1] text-zinc-100 border border-white/[0.2]">
                {selectedMcps.length} selected
              </span>
            )}
          </div>
          <div
            role="group"
            aria-label="MCP mode"
            className="inline-flex items-center p-0.5 rounded-full bg-[#17171a] border border-white/[0.08]"
          >
            <button
              type="button"
              aria-pressed={mcpMode === 'default'}
              disabled={locked}
              onClick={() => onSelectMcpMode('default')}
              className={segmentClass(mcpMode === 'default')}
            >
              Default
            </button>
            <button
              type="button"
              aria-pressed={mcpMode === 'none'}
              disabled={locked}
              onClick={() => onSelectMcpMode('none')}
              className={segmentClass(mcpMode === 'none')}
            >
              Off
            </button>
          </div>
        </div>

        {hasExtensions && (
          <>
            {extensionsError && !extensions && (
              <p role="alert" className="text-xs text-red-400">
                {extensionsError}
              </p>
            )}
            {loadingExtensions && !extensions ? (
              <p className="text-xs text-zinc-500 py-1">Loading MCP servers...</p>
            ) : extensions && mcps.length === 0 ? (
              <div className="py-1">
                <p className="text-xs text-zinc-500">
                  {isOpencode ? 'No MCP servers configured in OpenCode' : 'No MCP servers configured'}
                </p>
                {isOpencode && (
                  <p className="text-[11px] text-zinc-600 mt-0.5">
                    Add one with: <code className="font-mono">opencode mcp add --global</code>
                  </p>
                )}
              </div>
            ) : mcps.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {mcps.map((m) => {
                  const isSelected =
                    mcpMode === 'custom'
                      ? selectedMcps.includes(m.id)
                      : mcpMode === 'default'
                        ? m.enabled
                        : false;
                  const chipClass =
                    mcpMode === 'custom' && isSelected
                      ? 'bg-white/[0.1] border-white/[0.2] text-zinc-100'
                      : mcpMode === 'default' && isSelected
                        ? 'bg-white/[0.05] border-white/[0.16] text-zinc-200 hover:border-white/[0.25]'
                        : 'bg-[#17171a] border-white/[0.06] text-zinc-500 hover:text-zinc-300';
                  // OpenCode cannot enable per chat what is disabled globally.
                  const globallyOff = isOpencode && !m.enabled;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      aria-pressed={isSelected && !globallyOff}
                      disabled={locked || globallyOff}
                      onClick={() => onToggleMcp(m.id)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors disabled:opacity-50 ${
                        globallyOff
                          ? 'bg-[#17171a] border-white/[0.06] text-zinc-600 cursor-not-allowed'
                          : chipClass
                      }`}
                    >
                      {mcpMode === 'custom' && isSelected && !globallyOff && (
                        <Check className="w-3 h-3 shrink-0" />
                      )}
                      <span>{m.name}</span>
                      {m.managed && <span className="text-[10px] text-zinc-500">tillr</span>}
                      {globallyOff && (
                        <span className="text-[10px] text-zinc-500">
                          {m.summary || 'Disabled globally'}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* Collapsible Global defaults disclosure (collapsed by default) */}
      {hasExtensions && (
        <div className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] overflow-hidden">
          <button
            type="button"
            aria-expanded={globalExpanded}
            onClick={() => setGlobalExpanded(!globalExpanded)}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-white/[0.03] transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-200">
              {globalExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              )}
              <span>Global defaults</span>
            </span>
            <span className="text-[11px] text-zinc-500 shrink-0">{globalSummary}</span>
          </button>

          {globalExpanded && (
            <div className="px-3.5 pb-3 pt-1 border-t border-white/[0.06] space-y-3">
              {extensionsError && extensions && (
                <p role="alert" className="text-xs text-red-400">
                  {extensionsError}
                </p>
              )}

              {loadingExtensions && !extensions ? (
                <p className="text-xs text-zinc-500 py-2 text-center">
                  Loading global defaults...
                </p>
              ) : extensions ? (
                <>
                  {!isOpencode && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-zinc-400">Global Plugins</p>
                    {plugins.length === 0 ? (
                      <p className="text-xs text-zinc-500">No plugins configured</p>
                    ) : (
                      <div className="rounded-lg bg-[#17171a] border border-white/[0.06] divide-y divide-white/[0.04]">
                        {plugins.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 px-3 py-2"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-zinc-200 truncate">
                                {item.name}
                              </p>
                              {item.summary && (
                                <p className="text-[11px] text-zinc-500 truncate">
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
                    <p className="text-[11px] font-medium text-zinc-400">Global MCP Servers</p>
                    {mcps.length === 0 ? (
                      <p className="text-xs text-zinc-500">No MCP servers configured</p>
                    ) : (
                      <div className="rounded-lg bg-[#17171a] border border-white/[0.06] divide-y divide-white/[0.04]">
                        {mcps.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between gap-2 px-3 py-2"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-zinc-200 truncate">
                                {item.name}
                                {item.managed && (
                                  <span className="ml-1.5 text-[10px] text-zinc-500">tillr</span>
                                )}
                              </p>
                              {item.summary && (
                                <p className="text-[11px] text-zinc-500 truncate">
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
