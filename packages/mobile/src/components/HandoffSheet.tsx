import { useEffect, useState } from 'react';
import type { AgentType, ModelsResponse } from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import { Check, ChevronRight } from 'lucide-react';
import { BottomSheet } from './BottomSheet';
import { AgentIcon } from './AgentIcon';
import { AGENT_ORDER, agentMeta, agentSubscription } from '../agents';
import { MarkdownBlock } from './MessageBubble';
import { parseHandoffContext } from '../handoff';
import { NATIVE_MODELS_UNAVAILABLE } from '../nativeBilling';

/** `summary`: the daemon has the agent write a note. `quick`: the client carries the last exchange over. */
export type HandoffContextMode = 'summary' | 'quick';

/** Values the sheet opens with; remount it (new `key`) to apply new ones. */
export interface HandoffSheetInitial {
  agent: AgentType | null;
  mode: HandoffContextMode;
  model?: string;
  nextRequest?: string;
}

const CONTEXT_OPTIONS: ReadonlyArray<{ id: HandoffContextMode; label: string; hint: string }> = [
  { id: 'summary', label: 'Summary note', hint: 'The agent writes a short note' },
  { id: 'quick', label: 'Quick carry-over', hint: 'Last request and reply, no extra tokens' },
];

const HEADING_CLASS = 'block px-1 text-[11px] font-semibold uppercase tracking-wider text-muted';

interface HandoffSheetProps {
  open: boolean;
  onClose: () => void;
  initial: HandoffSheetInitial;
  /** Read-only excerpt that quick carry-over sends to the new session. */
  context: string;
  summaryAvailable: boolean;
  quickAvailable: boolean;
  /** True while the new session is being created. */
  busy?: boolean;
  onConfirm: (
    target: AgentType,
    mode: HandoffContextMode,
    nextRequest: string,
    model?: string,
  ) => void | Promise<void>;
  /** Loads the models of the target subscription; without it the model row is hidden. */
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
}

/** Handoff form: agent, model, how to carry the context over and what to do next. */
export function HandoffSheet({
  open,
  onClose,
  initial,
  context,
  summaryAvailable,
  quickAvailable,
  busy = false,
  onConfirm,
  onListModels,
}: HandoffSheetProps) {
  const [target, setTarget] = useState<AgentType | null>(initial.agent);
  const [mode, setMode] = useState<HandoffContextMode>(initial.mode);
  const [nextRequest, setNextRequest] = useState(initial.nextRequest ?? '');
  const [model, setModel] = useState<string | undefined>(initial.model);
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [pickingModel, setPickingModel] = useState(false);
  const [modelFilter, setModelFilter] = useState('');

  const selectAgent = (next: AgentType) => {
    if (next === target) return;
    setTarget(next);
    setModel(undefined);
  };

  // Load the target's models as soon as it is chosen; the default stays usable meanwhile.
  useEffect(() => {
    setModels(null);
    setModelsError(null);
    setPickingModel(false);
    setModelFilter('');
    if (!open || !target || !onListModels) {
      setLoadingModels(false);
      return;
    }
    let cancelled = false;
    setLoadingModels(true);
    Promise.resolve()
      .then(() => onListModels(target))
      .then((res) => {
        if (!cancelled) setModels(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setModelsError(
            target === 'native'
              ? NATIVE_MODELS_UNAVAILABLE
              : (err as Error).message || 'Failed to load models',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, target, onListModels]);

  const modelLabel = model
    ? (models?.models.find((m) => m.value === model)?.label ?? model)
    : DEFAULT_MODEL_TITLE;
  const needle = modelFilter.trim().toLowerCase();
  const filteredModels = visibleModels(models, model).filter(
    (m) =>
      !needle ||
      m.label.toLowerCase().includes(needle) ||
      m.value.toLowerCase().includes(needle),
  );

  const targetLabel = target ? agentMeta(target).label : '';
  const sections = parseHandoffContext(context);
  const modeAvailable = { summary: summaryAvailable, quick: quickAvailable };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={pickingModel ? 'Choose model' : 'Handoff'}
      subtitle={pickingModel ? `Model for ${targetLabel}` : 'Continue this chat in a new one'}
      bodyClassName="space-y-4"
      footer={
        !pickingModel ? (
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="shrink-0 rounded-full border border-default px-4 py-2 text-xs font-medium text-body hover:bg-elevated active:scale-95 disabled:opacity-50 transition-all"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => target && void onConfirm(target, mode, nextRequest, model)}
              disabled={busy || !target}
              aria-busy={busy}
              className="flex-1 rounded-full bg-accent text-on-accent text-xs font-medium px-4 py-2 active:scale-95 disabled:opacity-60 transition-all"
            >
              {busy && mode === 'summary' ? 'Preparing handoff note…' : 'Continue'}
            </button>
          </div>
        ) : undefined
      }
    >
      {pickingModel ? (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setPickingModel(false)}
            className="rounded-full border border-default px-4 py-2 text-xs font-medium text-body hover:bg-elevated active:scale-95 transition-all"
          >
            Back
          </button>
          <input
            type="text"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
            placeholder="Filter models…"
            aria-label="Filter models"
            className="w-full field px-3.5 py-2.5 text-sm"
          />
          <div
            role="radiogroup"
            aria-label="Model"
            className="rounded-box border border-default p-1 space-y-0.5 max-h-[44dvh] overflow-y-auto"
          >
            {(!needle || DEFAULT_MODEL_TITLE.toLowerCase().includes(needle)) && (
              <button
                type="button"
                role="radio"
                aria-checked={!model}
                onClick={() => {
                  setModel(undefined);
                  setPickingModel(false);
                }}
                className="row w-full flex items-center justify-between gap-2 px-2.5 py-2.5 text-left text-sm text-body"
              >
                <span className="min-w-0">
                  <span className="block">{DEFAULT_MODEL_TITLE}</span>
                  <span className="block text-xs text-dim line-clamp-2">
                    {defaultModelDescription(models)}
                  </span>
                </span>
                {!model && <Check className="w-4 h-4 text-primary shrink-0" />}
              </button>
            )}
            {filteredModels.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={model === opt.value}
                onClick={() => {
                  setModel(opt.value);
                  setPickingModel(false);
                }}
                className="row w-full flex items-center justify-between gap-2 px-2.5 py-2.5 text-left"
              >
                <span className="min-w-0">
                  <span className="block text-sm text-body truncate">{opt.label}</span>
                  {opt.description && (
                    <span className="block text-xs text-dim line-clamp-2">
                      {opt.description}
                    </span>
                  )}
                </span>
                {model === opt.value && <Check className="w-4 h-4 text-primary shrink-0" />}
              </button>
            ))}
          </div>
          {loadingModels && (
            <p className="text-xs text-dim text-center py-2">Loading models...</p>
          )}
          {modelsError && <p className="text-xs text-danger">{modelsError}</p>}
        </div>
      ) : (
        <>
          <section className="space-y-1.5">
            <h3 className={HEADING_CLASS}>Agent</h3>
            <div role="radiogroup" aria-label="Agent" className="grid grid-cols-2 gap-1">
              {AGENT_ORDER.map((candidate) => {
                const meta = agentMeta(candidate);
                const selected = candidate === target;
                return (
                  <button
                    key={candidate}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => selectAgent(candidate)}
                    disabled={busy}
                    aria-label={`${meta.label}, ${agentSubscription(candidate)}`}
                    className={`row min-h-[52px] min-w-0 flex items-center gap-2.5 px-2.5 py-2 text-left transition-colors ${selected ? 'bg-accent-soft' : ''}`}
                  >
                    <span className={`shrink-0 inline-flex items-center justify-center ${meta.text}`}>
                      <AgentIcon agent={candidate} className="w-5 h-5" />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-semibold text-primary truncate">{meta.label}</span>
                      <span className="block text-xs text-muted leading-snug truncate">
                        {agentSubscription(candidate)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {target && onListModels && (
            <section className="space-y-1.5">
              <button
                type="button"
                onClick={() => setPickingModel(true)}
                disabled={busy}
                aria-label={`Model: ${modelLabel}`}
                className="field w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left"
              >
                <span className="min-w-0">
                  <span className="block text-[11px] font-semibold uppercase tracking-wider text-muted">
                    Model
                  </span>
                  <span className="block text-sm text-body truncate">{modelLabel}</span>
                </span>
                <ChevronRight className="w-4 h-4 text-dim shrink-0" />
              </button>
              {loadingModels && (
                <p className="px-1 text-xs text-dim">Loading models...</p>
              )}
              {modelsError && <p className="px-1 text-xs text-danger">{modelsError}</p>}
            </section>
          )}

          <section className="space-y-1.5">
            <h3 className={HEADING_CLASS}>Context</h3>
            <div role="radiogroup" aria-label="Context" className="space-y-1">
              {CONTEXT_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={mode === option.id}
                  aria-label={option.label}
                  aria-describedby={`handoff-context-${option.id}`}
                  onClick={() => setMode(option.id)}
                  disabled={busy || !modeAvailable[option.id]}
                  className={`row w-full flex items-center justify-between gap-2 px-2.5 py-2 text-left disabled:opacity-50 ${mode === option.id ? 'bg-accent-soft' : ''}`}
                >
                  <span className="min-w-0">
                    <span className="block text-sm text-primary">{option.label}</span>
                    <span id={`handoff-context-${option.id}`} className="block text-xs text-muted">
                      {option.hint}
                    </span>
                  </span>
                  {mode === option.id && <Check className="w-4 h-4 text-primary shrink-0" />}
                </button>
              ))}
            </div>
            {mode === 'quick' && (
              <div
                data-testid="handoff-context-preview"
                className="rounded-box bg-base border border-default px-3.5 py-3 max-h-[28dvh] overflow-y-auto text-sm leading-relaxed text-body space-y-3"
              >
                {sections ? (
                  <>
                    {sections.request !== undefined && (
                      <div>
                        <p className="mb-1 text-[11px] font-medium text-dim">Last user request</p>
                        <MarkdownBlock text={sections.request} />
                      </div>
                    )}
                    {sections.reply !== undefined && (
                      <div>
                        <p className="mb-1 text-[11px] font-medium text-dim">Last assistant reply</p>
                        <MarkdownBlock text={sections.reply} />
                      </div>
                    )}
                  </>
                ) : (
                  <MarkdownBlock text={context} />
                )}
              </div>
            )}
          </section>

          <section className="space-y-1.5">
            <label htmlFor="handoff-next-request" className={HEADING_CLASS}>
              What to do next (optional)
            </label>
            <textarea
              id="handoff-next-request"
              value={nextRequest}
              onChange={(e) => setNextRequest(e.target.value)}
              rows={3}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: 'nearest' })}
              disabled={busy}
              placeholder="e.g. continue the task, run the tests…"
              className="w-full resize-none field-box px-3.5 py-2.5 text-sm"
            />
          </section>
        </>
      )}
    </BottomSheet>
  );
}
