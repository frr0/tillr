import { useCallback, useEffect, useReducer, useRef } from 'react';
import { inboxPrefix, type Captured } from './capture';
import type { Attachment } from './message';

export const MAX_IMAGES = 5;

interface State {
  /** Pending attachments of each chat, so that they never follow the user to another one. */
  drafts: Record<string, Attachment[]>;
  notice: { chat: string; message: string } | null;
  lastId: number;
}

type Action =
  | { type: 'add'; chat: string; items: Captured[] }
  | { type: 'remove'; ids: number[] }
  | { type: 'rename'; from: string; to: string };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'add': {
      let { lastId } = state;
      const list = [...(state.drafts[action.chat] ?? [])];
      let message: string | null = null;
      for (const item of action.items) {
        if (item.kind === 'notice') message = item.message;
        else if (item.kind === 'image' && list.filter((a) => a.kind === 'image').length >= MAX_IMAGES) {
          message = `At most ${MAX_IMAGES} images per message.`;
        } else list.push({ ...item, id: ++lastId });
      }
      return { drafts: { ...state.drafts, [action.chat]: list }, notice: message ? { chat: action.chat, message } : null, lastId };
    }
    case 'remove':
      return {
        ...state,
        notice: null,
        drafts: Object.fromEntries(
          Object.entries(state.drafts).map(([chat, list]) => [chat, list.filter((a) => !action.ids.includes(a.id))]),
        ),
      };
    case 'rename': {
      const { [action.from]: moved, ...drafts } = state.drafts;
      if (!moved || action.from === action.to) return state;
      const notice = state.notice?.chat === action.from ? { ...state.notice, chat: action.to } : state.notice;
      return { ...state, notice, drafts: { ...drafts, [action.to]: [...(drafts[action.to] ?? []), ...moved] } };
    }
  }
}

export function useAttachments() {
  const [state, dispatch] = useReducer(reducer, { drafts: {}, notice: null, lastId: 0 });
  const add = useCallback((chat: string, items: Captured[]) => dispatch({ type: 'add', chat, items }), []);
  const remove = useCallback((ids: number[]) => dispatch({ type: 'remove', ids }), []);
  const rename = useCallback((from: string, to: string) => dispatch({ type: 'rename', from, to }), []);
  return { drafts: state.drafts, notice: state.notice, add, remove, rename };
}

/**
 * Takes what the service worker left for this window, once each. While no chat is ready the items
 * stay in session storage.
 */
export function useInbox(chat: string, ready: boolean, add: (chat: string, items: Captured[]) => void) {
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const taken = useRef(new Set<string>());

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    let unsubscribe = () => {};
    void chrome.windows.getCurrent().then(({ id }) => {
      if (cancelled || id === undefined) return;
      const prefix = inboxPrefix(id);
      const take = async () => {
        const all = await chrome.storage.session.get(null);
        if (cancelled) return;
        const keys = Object.keys(all)
          .filter((key) => key.startsWith(prefix) && !taken.current.has(key))
          .sort();
        if (!keys.length) return;
        for (const key of keys) taken.current.add(key);
        await chrome.storage.session.remove(keys);
        add(chatRef.current, keys.map((key) => all[key] as Captured));
      };
      const listener = (changes: Record<string, unknown>, area: string) => {
        if (area === 'session' && Object.keys(changes).some((key) => key.startsWith(prefix))) void take();
      };
      chrome.storage.onChanged.addListener(listener);
      unsubscribe = () => chrome.storage.onChanged.removeListener(listener);
      void take();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [ready, add]);
}
