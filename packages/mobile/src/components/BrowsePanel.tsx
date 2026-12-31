import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { BrowseItem, BrowseKind, BrowsePreview, BrowseResponse, SharedExtensionsResponse } from '@tillr/shared';
import { TillrClient, type ConnectionConfig } from '../api/client';
import { BrowseInstallSheet } from './BrowseInstallSheet';
import { isHttps, KIND_NOUN, openHttps, PRIMARY_BUTTON, SECONDARY_BUTTON } from './browseShared';
import { FIELD, tabClass } from './shapes';

const KINDS: readonly BrowseKind[] = ['mcp', 'skill'];
const KIND_TAB: Record<BrowseKind, string> = { mcp: 'MCP', skill: 'Skills' };
const DEBOUNCE_MS = 300;
const WRAP = 'min-w-0 [overflow-wrap:anywhere]';

interface Listing {
  kind: BrowseKind;
  q: string;
  res: BrowseResponse;
  items: BrowseItem[];
}

interface Review {
  kind: BrowseKind;
  item: BrowseItem;
  preview?: BrowsePreview;
  error?: string;
}

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

export function BrowsePanel({
  config,
  onInstalled,
  onChanged,
  backRef,
}: {
  config: ConnectionConfig;
  onInstalled: (res: SharedExtensionsResponse) => void;
  /** An install finished, even if this panel was left meanwhile: other lists must reload. */
  onChanged: (kind: BrowseKind) => void;
  /** Lets the hardware back button close an open preview first. */
  backRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const [kind, setKind] = useState<BrowseKind>('skill');
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ text: string; more: boolean } | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [installed, setInstalled] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [installing, setInstalling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Generations: responses that no longer match what is on screen are dropped.
  const listGen = useRef(0);
  const actionGen = useRef(0);
  const moreRef = useRef(false);
  const previewingRef = useRef(false);
  const installingRef = useRef(false);

  const resetActions = () => {
    actionGen.current += 1;
    previewingRef.current = false;
    installingRef.current = false;
    setPending(null);
    setReview(null);
    setInstalling(false);
    setNotice(null);
  };

  useEffect(() => {
    resetActions();
    setInstalled(new Set());
    setListing(null);
    return () => {
      actionGen.current += 1;
    };
  }, [config]);

  useEffect(() => {
    const timer = setTimeout(() => setQ(input.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [input]);

  const load = async (offset: number) => {
    const gen = offset ? listGen.current : ++listGen.current;
    if (offset) moreRef.current = true;
    setLoading(true);
    setError(null);
    setUnsupported(false);
    try {
      const res = await new TillrClient(config).browseExtensions(kind, { q, offset });
      if (listGen.current !== gen) return;
      setListing((prev) => {
        const before = offset && prev ? prev.items : [];
        const seen = new Set(before.map((i) => i.id));
        return { kind, q, res, items: [...before, ...res.items.filter((i) => !seen.has(i.id))] };
      });
      setLoading(false);
    } catch (e) {
      if (listGen.current !== gen) return;
      setLoading(false);
      if ((e as { status?: number } | null)?.status === 404) {
        setListing(null);
        setUnsupported(true);
      } else {
        if (!offset) setListing(null);
        setError({ text: message(e, 'Failed to load the catalog'), more: offset > 0 });
      }
    } finally {
      if (listGen.current === gen) moreRef.current = false;
    }
  };

  useEffect(() => {
    moreRef.current = false;
    void load(0);
    return () => {
      listGen.current += 1;
    };
  }, [config, kind, q, attempt]);

  const changeKind = (next: BrowseKind) => {
    if (next === kind) return;
    resetActions();
    listGen.current += 1;
    setListing(null);
    setError(null);
    setUnsupported(false);
    setLoading(true);
    setQ(input.trim());
    setKind(next);
  };

  const preview = async (forKind: BrowseKind, item: BrowseItem) => {
    if (previewingRef.current) return;
    previewingRef.current = true;
    const gen = actionGen.current;
    setPending(item.id);
    setNotice(null);
    let next: Review;
    try {
      next = { kind: forKind, item, preview: await new TillrClient(config).previewExtension(forKind, item.id) };
    } catch (e) {
      next = { kind: forKind, item, error: message(e, 'Preview failed') };
    }
    if (actionGen.current !== gen) return;
    previewingRef.current = false;
    setPending(null);
    setReview(next);
  };

  const cancel = () => {
    if (installingRef.current) return;
    // A preview still in flight must not reopen the panel.
    actionGen.current += 1;
    previewingRef.current = false;
    setPending(null);
    setReview(null);
  };

  useEffect(() => {
    if (!backRef) return;
    backRef.current = review
      ? () => {
          cancel();
          return true;
        }
      : null;
    return () => {
      backRef.current = null;
    };
  });

  const install = async (previewId: string, values?: Record<string, string>) => {
    if (!review || installingRef.current) return;
    installingRef.current = true;
    const { kind: forKind, item } = review;
    const gen = actionGen.current;
    setInstalling(true);
    try {
      const req = values ? { previewId, confirm: true as const, values } : { previewId, confirm: true as const };
      const res = await new TillrClient(config).installExtension(forKind, req);
      onChanged(forKind);
      if (actionGen.current !== gen) return;
      onInstalled(res);
      setInstalled((prev) => new Set(prev).add(`${forKind}:${item.id}`));
      setReview(null);
      setNotice(`Installed ${item.name}. Available in new chats.`);
    } catch (e) {
      if (actionGen.current !== gen) return;
      const status = (e as { status?: number } | null)?.status;
      const terminal = status === 410 || status === 409;
      setReview({
        kind: forKind,
        item,
        ...(terminal ? {} : { preview: review.preview }),
        error: message(e, 'Install failed'),
      });
    }
    installingRef.current = false;
    setInstalling(false);
  };

  const shown = listing?.kind === kind ? listing : null;
  const source = shown?.res.source;

  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Catalog kind" className="flex gap-1">
        {KINDS.map((k, i) => (
          <button
            key={k}
            type="button"
            role="tab"
            id={`browse-tab-${k}`}
            aria-selected={kind === k}
            aria-controls="browse-panel"
            tabIndex={kind === k ? 0 : -1}
            onClick={() => changeKind(k)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
              e.preventDefault();
              const next = KINDS[(i + 1) % KINDS.length];
              changeKind(next);
              document.getElementById(`browse-tab-${next}`)?.focus();
            }}
            className={`flex-1 ${tabClass(kind === k)}`}
          >
            {KIND_TAB[k]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="browse-panel" aria-labelledby={`browse-tab-${kind}`} className="space-y-3">
        <input
          type="search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          aria-label="Search the catalog"
          placeholder="Search"
          autoComplete="off"
          autoCapitalize="none"
          className={`w-full ${FIELD}`}
        />
        {source && (
          <p className={`text-[11px] text-dim ${WRAP}`}>
            Source:{' '}
            {isHttps(source.url) ? (
              <button type="button" onClick={() => openHttps(source.url)} className="min-h-11 underline">
                {source.name}
              </button>
            ) : (
              source.name
            )}
          </p>
        )}
        {shown?.res.stale && (
          <p className="text-xs text-body dot before:bg-warning">The catalog could not be refreshed; this is an older copy.</p>
        )}
        {notice && (
          <p role="status" className={`text-xs text-body dot before:bg-success ${WRAP}`}>
            {notice}
          </p>
        )}
        {unsupported && (
          <p className="text-xs text-body dot before:bg-warning">
            This daemon cannot browse {kind === 'mcp' ? 'MCP servers' : 'skills'} yet.
          </p>
        )}
        {shown && shown.items.length === 0 && !loading && (
          <p className="text-xs text-dim">No {KIND_NOUN[kind]}s found.</p>
        )}
        {shown && shown.items.length > 0 && (
          <ul aria-label="Catalog" className="divide-y divide-default">
            {shown.items.map((item) => {
              const isInstalled = item.installed || installed.has(`${kind}:${item.id}`);
              const link = isHttps(item.url);
              return (
                <li key={item.id} data-testid={`browse-${item.id}`} className="min-w-0 space-y-1 py-3">
                  <p className={`text-sm text-primary ${WRAP}`}>{item.name}</p>
                  {item.category && <p className={`text-[11px] text-dim ${WRAP}`}>{item.category}</p>}
                  {item.summary && <p className={`text-[11px] text-muted ${WRAP}`}>{item.summary}</p>}
                  {item.repo && <p className={`text-[11px] font-mono text-dim ${WRAP}`}>{item.repo}</p>}
                  <div className="flex flex-wrap items-center gap-3">
                    {isInstalled ? (
                      <span className="text-xs text-body dot before:bg-success">Installed</span>
                    ) : item.installable ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void preview(kind, item)}
                          aria-disabled={pending !== null}
                          aria-busy={pending === item.id}
                          aria-label={`Install ${item.name}`}
                          className={PRIMARY_BUTTON}
                        >
                          {pending === item.id ? 'Loading preview…' : 'Install'}
                        </button>
                        {link && (
                          <button
                            type="button"
                            onClick={() => openHttps(item.url)}
                            aria-label={`Repository of ${item.name}`}
                            className={SECONDARY_BUTTON}
                          >
                            Repo
                          </button>
                        )}
                      </>
                    ) : (
                      link && (
                        <button
                          type="button"
                          onClick={() => openHttps(item.url)}
                          aria-label={`Open repo of ${item.name}`}
                          className={SECONDARY_BUTTON}
                        >
                          Open repo
                        </button>
                      )
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {loading && <p className="text-xs text-dim">Loading…</p>}
        {error && (
          <div className="space-y-2">
            <p role="alert" className={`text-xs text-danger ${WRAP}`}>
              {error.text}
            </p>
            <button
              type="button"
              onClick={() => (error.more && shown ? void load(shown.items.length) : setAttempt((n) => n + 1))}
              className={SECONDARY_BUTTON}
            >
              Retry
            </button>
          </div>
        )}
        {shown && !error && shown.items.length < shown.res.total && (
          <button
            type="button"
            disabled={loading || shown.q !== input.trim()}
            onClick={() => {
              if (!moreRef.current) void load(shown.items.length);
            }}
            className={`w-full ${SECONDARY_BUTTON}`}
          >
            Load more
          </button>
        )}
      </div>
      {review && (
        <BrowseInstallSheet
          kind={review.kind}
          itemUrl={review.item.url}
          preview={review.preview}
          error={review.error}
          previewing={pending !== null}
          installing={installing}
          onCancel={cancel}
          onInstall={(id, values) => void install(id, values)}
          onRetry={() => void preview(review.kind, review.item)}
        />
      )}
    </div>
  );
}
