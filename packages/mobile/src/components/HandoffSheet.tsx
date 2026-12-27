import { useEffect, useState } from 'react';
import type { AgentType, ModelsResponse } from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import { Check, ChevronRight } from 'lucide-react';
import { BottomSheet } from './BottomSheet';
import { AgentIcon } from './AgentIcon';
import { agentMeta, agentSubscription } from '../agents';
import { MarkdownBlock } from './MessageBubble';
import { handoffTargets, parseHandoffContext } from '../handoff';
import { AGENT_ORDER } from '../agents';
import { NATIVE_MODELS_UNAVAILABLE } from '../nativeBilling';

interface HandoffSheetProps {
  open: boolean;
  onClose: () => void;
  /** Agent the chat is currently running with; it is excluded from the choices. */
  agent: AgentType;
  /** Read-only summary that will be sent to the new session. */
  context: string;
  /** True while the new session is being created. */
  busy?: boolean;
  onConfirm: (target: AgentType, nextRequest: string, model?: string) => void | Promise<void>;
  /** Loads the models of the target subscription; without it the model row is hidden. */
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  /**
   * Daemon handoff mode: every harness is selectable (current one preselected), and the
   * agent writes the note itself, so the summary and next-request fields are hidden.
   */
  daemonMode?: boolean;
}

/**
 * Two-step handoff picker: choose the harness/subscription that continues the chat,
 * then review the summary and optionally append a next request before sending.
 */
export function HandoffSheet({
  open,
  onClose,
  agent,
  context,
  busy = false,
  onConfirm,
  onListModels,
  daemonMode = false,
}: HandoffSheetProps) {
  const [target, setTarget] = useState<AgentType | null>(null);
  const [nextRequest, setNextRequest] = useState('');
  const [model, setModel] = useState<string | undefined>(undefined);
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [pickingModel, setPickingModel] = useState(false);
  const [modelFilter, setModelFilter] = useState('');

  useEffect(() => {
    if (!open) return;
    setTarget(daemonMode ? agent : null);
    setNextRequest('');
    setModel(undefined);
    setPickingModel(false);
    setModelFilter('');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Load the target's models as soon as it is chosen; the default stays usable meanwhile.
  useEffect(() => {
    setModel(undefined);
    setModels(null);
    setModelsError(null);
    setPickingModel(false);
    setModelFilter('');
    if (!target || !onListModels) {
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
  }, [target, onListModels]);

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
  const candidates = daemonMode ? AGENT_ORDER : handoffTargets(agent);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={
        target
          ? pickingModel
            ? 'Choose model'
            : `Continue with ${targetLabel}`
          : daemonMode
            ? 'New chat with handoff'
            : 'Continue with another subscription'
      }
      subtitle={
        target
          ? pickingModel
            ? `Model for ${targetLabel}`
            : daemonMode
              ? 'The agent writes a handoff note and the new chat starts from it'
              : 'Review the summary and add what to do next'
          : 'Choose the harness that will continue this chat'
      }
      bodyClassName="space-y-4"
      footer={
        target && !pickingModel ? (
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setTarget(null)}
              disabled={busy}
              className="shrink-0 rounded-full border border-white/[0.12] px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] active:scale-95 disabled:opacity-50 transition-all"
            >
              Back
            </button>
            <button
              type="button"
              onClick={() => void onConfirm(target, nextRequest, model)}
              disabled={busy}
              aria-busy={busy}
              className="flex-1 rounded-full bg-zinc-100 text-[#0a0a0b] text-xs font-medium px-4 py-2 active:scale-95 disabled:opacity-60 transition-all"
            >
              {busy && daemonMode ? 'Preparing handoff note…' : `Continue with ${targetLabel}`}
            </button>
          </div>
        ) : undefined
      }
    >
      {!target ? (
        <div className="rounded-xl overflow-hidden bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
          {candidates.map((candidate) => {
            const meta = agentMeta(candidate);
            return (
              <button
                key={candidate}
                type="button"
                onClick={() => setTarget(candidate)}
                aria-label={`${meta.label}, ${agentSubscription(candidate)}`}
                className="w-full min-h-[60px] flex items-center gap-3.5 px-4 py-3 text-left hover:bg-white/[0.04] active:bg-white/[0.06] transition-colors"
              >
                <span
                  className={`shrink-0 inline-flex items-center justify-center ${meta.text}`}
                >
                  <AgentIcon agent={candidate} className="w-5 h-5" />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-[#f4f4f5] truncate">
                    {meta.label}
                  </span>
                  <span className="block text-xs text-zinc-400 leading-snug truncate">
                    {agentSubscription(candidate)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : pickingModel ? (
        <div className="space-y-3">
          <button
            type="button"
            onClick={() => setPickingModel(false)}
            className="rounded-full border border-white/[0.12] px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] active:scale-95 transition-all"
          >
            Back
          </button>
          <input
            type="text"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
            placeholder="Filter models…"
            aria-label="Filter models"
            className="w-full rounded-xl bg-[#0a0a0b] border border-white/[0.08] px-3.5 py-2.5 text-sm text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.2]"
          />
          <div className="rounded-xl overflow-hidden bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04] max-h-[44dvh] overflow-y-auto">
            {(!needle || DEFAULT_MODEL_TITLE.toLowerCase().includes(needle)) && (
              <button
                type="button"
                onClick={() => {
                  setModel(undefined);
                  setPickingModel(false);
                }}
                className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm text-zinc-200 hover:bg-white/[0.04]"
              >
                <span className="min-w-0">
                  <span className="block">{DEFAULT_MODEL_TITLE}</span>
                  <span className="block text-xs text-zinc-500 line-clamp-2">
                    {defaultModelDescription(models)}
                  </span>
                </span>
                {!model && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
              </button>
            )}
            {filteredModels.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setModel(opt.value);
                  setPickingModel(false);
                }}
                className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-white/[0.04]"
              >
                <span className="min-w-0">
                  <span className="block text-sm text-zinc-200 truncate">{opt.label}</span>
                  {opt.description && (
                    <span className="block text-xs text-zinc-500 line-clamp-2">
                      {opt.description}
                    </span>
                  )}
                </span>
                {model === opt.value && <Check className="w-4 h-4 text-zinc-300 shrink-0" />}
              </button>
            ))}
          </div>
          {loadingModels && (
            <p className="text-xs text-zinc-500 text-center py-2">Loading models...</p>
          )}
          {modelsError && <p className="text-xs text-red-400">{modelsError}</p>}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-xl bg-[#0a0a0b] border border-white/[0.06] px-3.5 py-2.5">
            <span className={`shrink-0 inline-flex items-center justify-center ${agentMeta(target).text}`}>
              <AgentIcon agent={target} className="w-5 h-5" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-[#f4f4f5] truncate">{targetLabel}</span>
              <span className="block text-xs text-zinc-400 truncate">{agentSubscription(target)}</span>
            </span>
          </div>

          {onListModels && (
            <section className="space-y-1.5">
              <button
                type="button"
                onClick={() => setPickingModel(true)}
                disabled={busy}
                aria-label={`Model: ${modelLabel}`}
                className="w-full flex items-center justify-between gap-2 rounded-xl bg-[#0a0a0b] border border-white/[0.06] px-3.5 py-2.5 text-left hover:bg-white/[0.04] disabled:opacity-50"
              >
                <span className="min-w-0">
                  <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Model
                  </span>
                  <span className="block text-sm text-zinc-200 truncate">{modelLabel}</span>
                </span>
                <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
              </button>
              {loadingModels && (
                <p className="px-1 text-xs text-zinc-500">Loading models...</p>
              )}
              {modelsError && <p className="px-1 text-xs text-red-400">{modelsError}</p>}
            </section>
          )}

          {!daemonMode && (<>
          <section className="space-y-1.5">
            <h3 className="px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Summary that will be sent
            </h3>
            <div
              data-testid="handoff-context-preview"
              className="rounded-xl bg-[#0a0a0b] border border-white/[0.06] px-3.5 py-3 max-h-[28dvh] overflow-y-auto text-sm leading-relaxed text-zinc-200 space-y-3"
            >
              {sections ? (
                <>
                  {sections.request !== undefined && (
                    <div>
                      <p className="mb-1 text-[11px] font-medium text-zinc-500">Last user request</p>
                      <MarkdownBlock text={sections.request} />
                    </div>
                  )}
                  {sections.reply !== undefined && (
                    <div>
                      <p className="mb-1 text-[11px] font-medium text-zinc-500">Last assistant reply</p>
                      <MarkdownBlock text={sections.reply} />
                    </div>
                  )}
                </>
              ) : (
                <MarkdownBlock text={context} />
              )}
            </div>
          </section>

          <section className="space-y-1.5">
            <label
              htmlFor="handoff-next-request"
              className="block px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400"
            >
              Your next request (added at the end of the summary)
            </label>
            <textarea
              id="handoff-next-request"
              value={nextRequest}
              onChange={(e) => setNextRequest(e.target.value)}
              rows={3}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: 'nearest' })}
              disabled={busy}
              placeholder="e.g. continue the task, run the tests…"
              className="w-full resize-none rounded-xl bg-[#0a0a0b] border border-white/[0.08] px-3.5 py-2.5 text-sm text-[#f4f4f5] placeholder:text-zinc-600 focus:outline-none focus:border-white/[0.2] disabled:opacity-50"
            />
          </section>
          </>)}
        </>
      )}
    </BottomSheet>
  );
}
