import { useEffect, useState } from 'react';
import type { AgentType } from '@shellgui/shared';
import { BottomSheet } from './BottomSheet';
import { AgentIcon } from './AgentIcon';
import { agentMeta, agentSubscription } from '../agents';
import { MarkdownBlock } from './MessageBubble';
import { handoffTargets, parseHandoffContext } from '../handoff';

interface HandoffSheetProps {
  open: boolean;
  onClose: () => void;
  /** Agent the chat is currently running with; it is excluded from the choices. */
  agent: AgentType;
  /** Read-only summary that will be sent to the new session. */
  context: string;
  /** True while the new session is being created. */
  busy?: boolean;
  onConfirm: (target: AgentType, nextRequest: string) => void | Promise<void>;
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
}: HandoffSheetProps) {
  const [target, setTarget] = useState<AgentType | null>(null);
  const [nextRequest, setNextRequest] = useState('');

  useEffect(() => {
    if (!open) return;
    setTarget(null);
    setNextRequest('');
  }, [open]);

  const targetLabel = target ? agentMeta(target).label : '';
  const sections = parseHandoffContext(context);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={target ? `Continue with ${targetLabel}` : 'Continue with another subscription'}
      subtitle={
        target
          ? 'Review the summary and add what to do next'
          : 'Choose the harness that will continue this chat'
      }
      bodyClassName="space-y-4"
      footer={
        target ? (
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
              onClick={() => void onConfirm(target, nextRequest)}
              disabled={busy}
              aria-busy={busy}
              className="flex-1 rounded-full bg-[#d97757] text-[#171715] text-xs font-medium px-4 py-2 active:scale-95 disabled:opacity-60 transition-all"
            >
              Continue with {targetLabel}
            </button>
          </div>
        ) : undefined
      }
    >
      {!target ? (
        <div className="rounded-xl overflow-hidden bg-[#171715] border border-white/[0.06] divide-y divide-white/[0.04]">
          {handoffTargets(agent).map((candidate) => {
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
                  <span className="block text-sm font-semibold text-[#f4f3ee] truncate">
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
      ) : (
        <>
          <div className="flex items-center gap-3 rounded-xl bg-[#171715] border border-white/[0.06] px-3.5 py-2.5">
            <span className={`shrink-0 inline-flex items-center justify-center ${agentMeta(target).text}`}>
              <AgentIcon agent={target} className="w-5 h-5" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-[#f4f3ee] truncate">{targetLabel}</span>
              <span className="block text-xs text-zinc-400 truncate">{agentSubscription(target)}</span>
            </span>
          </div>

          <section className="space-y-1.5">
            <h3 className="px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Summary that will be sent
            </h3>
            <div
              data-testid="handoff-context-preview"
              className="rounded-xl bg-[#171715] border border-white/[0.06] px-3.5 py-3 max-h-[28dvh] overflow-y-auto text-sm leading-relaxed text-zinc-200 space-y-3"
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
              className="w-full resize-none rounded-xl bg-[#171715] border border-white/[0.08] px-3.5 py-2.5 text-sm text-[#f4f3ee] placeholder:text-zinc-600 focus:outline-none focus:border-[#d97757]/60 disabled:opacity-50"
            />
          </section>
        </>
      )}
    </BottomSheet>
  );
}
