import type { SessionBrowserStatus } from '@tillr/shared';
import type { Card, Choice } from '../browser/controller';
import type { PanelMessage, PanelState } from '../browser/port';
import { plainText } from '../browser/text';

const TITLES = { site: 'Allow this site?', share: 'Share this tab?' } as const;

/** Everything shown here may come from the page or the model: plain text, hidden characters escaped. */
export function BrowserCard({
  card,
  otherChat,
  asking,
  onRespond,
}: {
  card: Card;
  otherChat: boolean;
  /** Chrome's dialog for this card is open. */
  asking: boolean;
  onRespond: (choice: Choice) => void;
}) {
  const answer = (choice: Choice) => () => onRespond(choice);
  const answered = card.kind === 'action' && card.answered;
  const waiting = card.kind !== 'action' && (asking || card.waiting);
  return (
    <section aria-label="Browser permission request" className="card">
      {otherChat && <p className="text-xs font-medium text-body dot before:bg-warning">Asked by another chat.</p>}
      {card.kind === 'action' ? (
        <>
          <h2 className="break-words font-medium text-primary dot before:bg-warning">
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
          <h2 className="break-words font-medium text-primary dot before:bg-warning">{TITLES[card.kind]}</h2>
          {card.kind === 'share' && <p className="text-xs break-words">{plainText(card.title)}</p>}
          <p className="text-xs">The agent will be able to read pages on {plainText(card.site)}.</p>
          <pre className="code" aria-label="Address">{plainText(card.url)}</pre>
          <p className="text-xs">Chrome will ask next: choose Allow.</p>
          {waiting && <p role="status" className="text-xs">Waiting for Chrome…</p>}
          {card.error && <p role="alert" className="text-xs break-words text-danger">{plainText(card.error)}</p>}
        </>
      )}
      {answered && <p role="status" className="text-xs">Waiting for the daemon…</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="btn-danger" disabled={answered} onClick={answer('deny')}>
          Deny
        </button>
        {card.kind === 'action' && (
          <button type="button" className="btn-primary" disabled={answered} onClick={answer('once')}>
            Allow once
          </button>
        )}
        {card.kind !== 'action' && (
          <button type="button" className="btn-primary" disabled={asking} onClick={answer('site')}>
            {card.kind === 'share' ? (card.error ? 'Try again' : 'Share') : 'Allow for this chat'}
          </button>
        )}
        {card.kind === 'site' && (
          <button type="button" className="btn" disabled={asking} onClick={answer('always')}>
            Always allow
          </button>
        )}
        {card.kind === 'action' && card.grantable && (
          <button type="button" className="btn" disabled={answered} onClick={answer('site')}>
            Allow on this site
          </button>
        )}
      </div>
    </section>
  );
}

const LINK_PROBLEMS = {
  in_use: ['Another Chrome is using the browser tools.', 'takeover', 'Use this Chrome'],
  replaced: ['Browser control moved to another Chrome.', 'takeover', 'Use this Chrome'],
  refused: ['The daemon refused the browser connection. It may need to be updated.', 'retry', 'Retry'],
} as const;

/** The Browser grant of the shown chat, and what any chat controls right now. */
export function BrowserBar({
  state,
  sessionId,
  grant,
  error,
  onToggle,
  onShare,
  onStop,
  onPost,
}: {
  state: PanelState;
  sessionId: string | null;
  grant: { status?: SessionBrowserStatus; error?: string };
  error: string | null;
  onToggle: (enabled: boolean) => void;
  onShare: () => void;
  onStop: (sessionId: string) => void;
  onPost: (message: PanelMessage) => void;
}) {
  const { status } = grant;
  const problem = state.status in LINK_PROBLEMS ? LINK_PROBLEMS[state.status as keyof typeof LINK_PROBLEMS] : null;
  const other = (id: string) => (id === sessionId ? '' : ' (another chat)');
  return (
    <>
      {problem && (
        <p role="alert" className="flex w-full items-center gap-2">
          <span>{problem[0]}</span>
          <button type="button" className="btn" onClick={() => onPost({ type: problem[1] })}>
            {problem[2]}
          </button>
        </p>
      )}
      {sessionId && (
        <label className="flex items-center gap-1" title={status?.unavailableReason}>
          <input
            type="checkbox"
            role="switch"
            checked={status?.enabled ?? false}
            disabled={!status?.available}
            onChange={(e) => onToggle(e.target.checked)}
          />
          Browser
        </label>
      )}
      {sessionId && status?.enabled && (
        <button type="button" className="btn" disabled={state.status !== 'connected'} onClick={onShare}>
          Share this tab
        </button>
      )}
      {sessionId && status && !status.available && status.unavailableReason && (
        <span className="text-dim">{status.unavailableReason}</span>
      )}
      {sessionId && status?.approvalsRequired && <span className="text-dim">Approvals required</span>}
      {state.shared.map((s) => (
        <span key={s.sessionId} className="flex min-w-0 items-center gap-1 rounded-full bg-elevated px-2 text-muted">
          <span className="truncate">Shared: {plainText(s.title)}{other(s.sessionId)}</span>
          <button type="button" className="cursor-pointer" aria-label="Stop sharing" onClick={() => onPost({ type: 'revoke', sessionId: s.sessionId })}>
            ×
          </button>
        </span>
      ))}
      {state.controlled.map((c) => (
        <span key={c.sessionId} className="ml-auto flex items-center gap-2">
          <span className="break-all">Controlling: {plainText(c.site)}{other(c.sessionId)}</span>
          <button type="button" className="btn" aria-label="Stop browser control" onClick={() => onStop(c.sessionId)}>
            Stop
          </button>
        </span>
      ))}
      {state.notice && <p role="alert" className="w-full text-danger">{state.notice.message}</p>}
      {grant.error && <p role="alert" className="w-full text-danger">{plainText(grant.error)}</p>}
      {error && <p role="alert" className="w-full text-danger">{plainText(error)}</p>}
    </>
  );
}

/** Sites allowed for every chat. */
export function AlwaysSites({ sites, onRemove }: { sites: string[]; onRemove: (site: string) => void }) {
  return (
    <section aria-label="Always allowed sites" className="border-b border-default p-2 text-xs">
      <h2 className="font-medium text-primary">Always allowed sites</h2>
      {sites.length === 0 && <p className="text-dim">None.</p>}
      <ul>
        {sites.map((site) => (
          <li key={site} className="flex items-center justify-between gap-2">
            <span className="break-all">{plainText(site)}</span>
            <button type="button" className="btn" aria-label={`Remove ${plainText(site)}`} onClick={() => onRemove(site)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
