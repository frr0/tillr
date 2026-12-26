/**
 * Runs inside the page (isolated world, main frame). `pageAgent` is serialized by
 * `chrome.scripting.executeScript`, so it must not use anything declared outside its body.
 */
export interface Descriptor {
  role: string;
  name: string;
  /** Every label-like string of the element, to judge what it does. */
  hint: string;
  tag: string;
  type: string;
  href: string;
  formAction: string;
  formMethod: string;
  formSearch: boolean;
  formFields: number;
  autocomplete: string;
  editable: boolean;
  submits: boolean;
  toggle: boolean;
  download: boolean;
  newTab: boolean;
}

export type PageCommand =
  | { op: 'snapshot'; offset: number; pageChars: number; maxElements: number }
  | { op: 'describe'; docId: string; ref: string }
  | { op: 'scroll'; direction: 'up' | 'down' }
  | { op: 'click'; docId: string; ref: string; url: string; expected: Descriptor }
  | { op: 'type'; docId: string; ref: string; url: string; expected: Descriptor; text: string; submit: boolean };

export interface Snapshot {
  docId: string;
  url: string;
  title: string;
  text: string;
  totalChars: number;
  elements: (Descriptor & { ref: string })[];
}

export type PageReply =
  | { ok: true; snapshot?: Snapshot; descriptor?: Descriptor; url?: string }
  | { ok: false; error: 'stale_ref' | 'page_error'; message: string };

export function pageAgent(command: PageCommand): PageReply {
  const scope = globalThis as unknown as { __tillr?: { docId: string; refs: Map<string, Element> } };
  const random = () => Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('');
  const state = (scope.__tillr ??= { docId: random(), refs: new Map() });
  const stale: PageReply = { ok: false, error: 'stale_ref', message: 'The page changed; read it again' };
  const fail = (message: string): PageReply => ({ ok: false, error: 'page_error', message });

  const attr = (el: Element, name: string) => el.getAttribute(name) ?? '';
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
  const absolute = (value: string) => {
    try {
      return new URL(value, document.baseURI).href;
    } catch {
      return '';
    }
  };

  const hidden = (el: Element) => {
    if (el.hasAttribute('hidden')) return true;
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
  };
  const visible = (el: Element) => {
    if (!el.isConnected) return false;
    const check = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
    if (check) return check.call(el, { opacityProperty: true, visibilityProperty: true });
    for (let node: Element | null = el; node; node = node.parentElement) if (hidden(node)) return false;
    return true;
  };

  const isEditableHost = (el: Element) => {
    const value = el.getAttribute('contenteditable');
    return value !== null && value !== 'false';
  };

  /** Visible text, without the content of scripts, hidden nodes and editable fields. */
  const textOf = (root: Node): string => {
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === 3) {
        parts.push((node.textContent ?? '').replace(/\s+/g, ' '));
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (/^(script|style|noscript|template|textarea|select|iframe|svg|head)$/i.test(el.tagName)) return;
      if (isEditableHost(el) || hidden(el)) return;
      const block = /^(address|article|aside|blockquote|br|dd|div|dl|dt|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tr|ul)$/i.test(el.tagName);
      if (block) parts.push('\n');
      el.childNodes.forEach(walk);
      if (/^(td|th)$/i.test(el.tagName)) parts.push('\t');
      if (block) parts.push('\n');
    };
    walk(root);
    return parts.join('').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  const describe = (el: Element): Descriptor => {
    const rawTag = el.tagName.toLowerCase();
    const tag = isEditableHost(el) && rawTag !== 'input' && rawTag !== 'textarea' ? 'contenteditable' : rawTag;
    const type = tag === 'input' ? (attr(el, 'type') || 'text').toLowerCase() : tag === 'button' ? (attr(el, 'type') || 'submit').toLowerCase() : '';
    const buttonInput = tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(type);
    const editable =
      tag === 'textarea' || tag === 'select' || tag === 'contenteditable' ||
      (tag === 'input' && !buttonInput && type !== 'checkbox' && type !== 'radio');
    const labelledBy = attr(el, 'aria-labelledby')
      .split(/\s+/)
      .map((id) => (id && document.getElementById(id) ? textOf(document.getElementById(id)!) : ''))
      .join(' ');
    const labels = Array.from((el as HTMLInputElement).labels ?? [], textOf).join(' ');
    const content = editable ? '' : textOf(el);
    const alts = Array.from(el.querySelectorAll('img[alt]'), (img) => attr(img, 'alt')).join(' ');
    // The value of a button is its label; the value of any other field is never read.
    const value = buttonInput ? attr(el, 'value') : '';
    const candidates = [labelledBy, attr(el, 'aria-label'), labels, content, value, attr(el, 'alt'), alts, attr(el, 'title'), attr(el, 'placeholder')].map(clean);
    const implicit =
      tag === 'a' ? 'link'
      : tag === 'button' || buttonInput || tag === 'summary' ? 'button'
      : tag === 'select' ? 'combobox'
      : type === 'checkbox' || type === 'radio' ? type
      : editable ? 'textbox'
      : 'generic';

    const form = (el as HTMLInputElement).form ?? el.closest('form');
    const submits = !!form && (type === 'submit' || type === 'image');
    const own = submits ? el : null;
    // Attributes, not properties: fields named "action" or "method" shadow the properties.
    const formAction = form ? absolute((own && attr(own, 'formaction')) || attr(form, 'action') || location.href) : '';
    const fields = form
      ? Array.from(form.querySelectorAll('input, textarea, select')).filter(
          (f) => !/^(hidden|submit|button|reset|image)$/i.test(attr(f, 'type')),
        ).length
      : 0;
    const href = tag === 'a' && el.hasAttribute('href') ? absolute(attr(el, 'href')) : '';

    return {
      role: clean(attr(el, 'role')).toLowerCase().slice(0, 40) || implicit,
      name: (candidates.find(Boolean) ?? '').slice(0, 200),
      hint: clean([...candidates, attr(el, 'name'), attr(el, 'id'), value].join(' ')).slice(0, 1000),
      tag,
      type,
      href,
      formAction,
      formMethod: form ? ((own && attr(own, 'formmethod')) || attr(form, 'method') || 'get').toLowerCase() : '',
      formSearch: !!form && (attr(form, 'role') === 'search' || !!form.closest('[role="search"], search')),
      formFields: fields,
      autocomplete: attr(el, 'autocomplete').toLowerCase(),
      editable,
      submits,
      toggle: el.hasAttribute('aria-expanded') || el.hasAttribute('aria-haspopup'),
      download: el.hasAttribute('download'),
      newTab: attr(el, 'target') === '_blank' || (!!form && attr(form, 'target') === '_blank'),
    };
  };

  if (command.op === 'snapshot') {
    const text = document.body ? textOf(document.body) : '';
    state.refs = new Map();
    const snapshotId = random();
    const found = document.querySelectorAll(
      'a[href], button, input, select, textarea, summary, [onclick], [contenteditable], [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="textbox"]',
    );
    const elements: (Descriptor & { ref: string })[] = [];
    for (const el of Array.from(found)) {
      if (elements.length >= command.maxElements) break;
      if (attr(el, 'type').toLowerCase() === 'hidden' || !visible(el)) continue;
      const ref = `${snapshotId}-${elements.length}`;
      state.refs.set(ref, el);
      elements.push({ ref, ...describe(el) });
    }
    return {
      ok: true,
      snapshot: {
        docId: state.docId,
        url: location.href,
        title: document.title,
        text: text.slice(command.offset, command.offset + command.pageChars),
        totalChars: text.length,
        elements,
      },
    };
  }

  if (command.op === 'scroll') {
    window.scrollBy(0, (command.direction === 'down' ? 0.8 : -0.8) * window.innerHeight);
    return { ok: true };
  }

  const el = command.docId === state.docId ? state.refs.get(command.ref) : undefined;
  if (!el || !visible(el)) return stale;
  const descriptor = describe(el);
  if (command.op === 'describe') return { ok: true, descriptor, url: location.href };

  // Checked and performed in one synchronous step, so the page cannot swap the element in between.
  const expected = command.expected as unknown as Record<string, unknown>;
  const actual = descriptor as unknown as Record<string, unknown>;
  if (location.href !== command.url || Object.keys(actual).some((key) => actual[key] !== expected[key])) return stale;
  if (el.matches(':disabled') || attr(el, 'aria-disabled') === 'true') return fail('The element is disabled');
  const target = el as HTMLElement;

  if (command.op === 'click') {
    HTMLElement.prototype.click.call(target);
    return { ok: true };
  }

  if (el.hasAttribute('readonly')) return fail('The field is read-only');
  target.focus();
  const changed = () => {
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };
  // The prototype setter bypasses the value tracking of React, so it sees the input event as a change.
  const setValue = (prototype: object, value: string) => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(el, value);
    changed();
  };
  if (el instanceof HTMLInputElement) setValue(HTMLInputElement.prototype, command.text);
  else if (el instanceof HTMLTextAreaElement) setValue(HTMLTextAreaElement.prototype, command.text);
  else if (el instanceof HTMLSelectElement) {
    const option = Array.from(el.options).find((o) => o.value === command.text || clean(o.label || o.text) === command.text);
    if (!option) return fail('No such option');
    setValue(HTMLSelectElement.prototype, option.value);
  } else if (descriptor.tag === 'contenteditable') {
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (document.execCommand?.('insertText', false, command.text)) {
      target.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      target.textContent = command.text;
      changed();
    }
  } else return fail('Not a text field');

  if (command.submit) {
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    if (form) HTMLFormElement.prototype.requestSubmit.call(form);
    else {
      for (const type of ['keydown', 'keypress', 'keyup']) {
        target.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      }
    }
  }
  return { ok: true };
}
