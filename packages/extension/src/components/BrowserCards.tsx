import type { BrowserState, Card, Choice } from '../browser/controller';
import { plainText } from '../browser/text';

const TITLES = { site: 'Allow this site?', share: 'Share this tab?' } as const;

/** Everything shown here may come from the page or the model: plain text, hidden characters escaped. */
export function BrowserCard({ card, onRespond }: { card: Card; onRespond: (id: number, choice: Choice) => void }) {
  const answer = (choice: Choice) => () => onRespond(card.id, choice);
  return (
    <section aria-label="Browser permission request" className="card border-amber-500!">
      {card.kind === 'action' ? (
        <>
          <h2 className="break-words font-medium">
            {card.verb === 'click' ? 'Click' : card.submit ? 'Type and submit' : 'Type'} on {plainText(card.site)}
          </h2>
          <p className="text-xs break-all">
            {plainText(card.role)}: <bdi>{plainText(card.name) || '(no name)'}</bdi>
          </p>
          {card.destination && <pre className="code" aria-label="Destination">{plainText(card.destination)}</pre>}
          {card.text !== undefined && <pre className="code" aria-label="Text to type">{plainText(card.text)}</pre>}
        </>
      ) : (
        <>
          <h2 className="break-words font-medium">{TITLES[card.kind]}</h2>
          {card.kind === 'share' && <p className="text-xs break-words">{plainText(card.title)}</p>}
          <p className="text-xs">The agent will be able to read pages on {plainText(card.site)}.</p>
          <pre className="code" aria-label="Address">{plainText(card.url)}</pre>
          <p className="text-xs">Chrome will ask next: choose Allow.</p>
          {card.waiting && <p role="status" className="text-xs">Waiting for Chrome…</p>}
          {card.error && <p role="alert" className="text-xs break-words text-red-500">{plainText(card.error)}</p>}
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="btn" onClick={answer('deny')}>
          Deny
        </button>
        {card.kind === 'action' && (
          <button type="button" className="btn-primary" onClick={answer('once')}>
            Allow once
          </button>
        )}
        {card.kind !== 'action' && (
          <button type="button" className="btn-primary" disabled={card.waiting} onClick={answer('site')}>
            {card.error ? 'Try again' : card.kind === 'site' ? 'Allow site' : 'Share'}
          </button>
        )}
        {card.kind === 'action' && card.grantable && (
          <button type="button" className="btn" onClick={answer('site')}>
            Allow on this site
          </button>
        )}
      </div>
    </section>
  );
}

export function BrowserBar({
  state,
  stopped,
  onTakeBack,
  onShare,
  onRevoke,
  onStop,
}: {
  state: BrowserState;
  stopped: 'replaced' | 'refused' | null;
  onTakeBack: () => void;
  onShare: () => void;
  onRevoke: () => void;
  onStop: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-zinc-200 px-2 py-1 text-xs dark:border-zinc-800">
      {stopped && (
        <p role="alert" className="flex w-full items-center gap-2">
          <span>
            {stopped === 'replaced' ? 'Browser control moved to another window.' : 'Browser tools are not available for this chat.'}
          </span>
          <button type="button" className="btn" onClick={onTakeBack}>
            {stopped === 'replaced' ? 'Take it back' : 'Retry'}
          </button>
        </p>
      )}
      <button type="button" className="btn" onClick={onShare}>
        Share this tab
      </button>
      {state.shared !== null && (
        <span className="flex min-w-0 items-center gap-1 rounded-full border border-zinc-300 px-2 dark:border-zinc-700">
          <span className="truncate">Shared: {plainText(state.shared)}</span>
          <button type="button" className="cursor-pointer" aria-label="Stop sharing" onClick={onRevoke}>
            ×
          </button>
        </span>
      )}
      {state.controlling !== null && !stopped && (
        <span className="ml-auto flex items-center gap-2">
          <span className="break-all">Controlling: {plainText(state.controlling)}</span>
          <button type="button" className="btn" aria-label="Stop browser control" onClick={onStop}>
            Stop
          </button>
        </span>
      )}
      {state.notice && <p role="alert" className="w-full text-red-500">{state.notice}</p>}
    </div>
  );
}
