import { beforeEach, describe, expect, it } from 'vitest';
import { pageAgent, type Snapshot } from '../src/browser/page';

beforeEach(() => {
  delete (globalThis as { __tillr?: unknown }).__tillr;
  history.replaceState(null, '', '/');
});

const snapshot = (maxElements = 200): Snapshot => {
  const reply = pageAgent({ op: 'snapshot', offset: 0, pageChars: 1000, maxElements });
  if (!reply.ok) throw new Error(reply.message);
  return reply.snapshot!;
};
const find = (snap: Snapshot, name: string) => snap.elements.find((e) => e.name === name)!;
const act = (snap: Snapshot, name: string, text?: string, submit = false) => {
  const { ref, ...expected } = find(snap, name);
  const common = { docId: snap.docId, ref, url: snap.url, expected };
  return pageAgent(text === undefined ? { op: 'click', ...common } : { op: 'type', ...common, text, submit });
};

it('reads visible text only, never field values or hidden content', () => {
  document.body.innerHTML = `
    <h1>Title</h1><p>Shown</p><script>secret1()</script><style>.secret2{}</style>
    <div style="display:none">secret3</div><div hidden>secret4</div><span style="visibility:hidden">secret5</span>
    <input value="secret6" aria-label="City"><textarea aria-label="Notes">secret7</textarea>
    <div contenteditable="true" aria-label="Body">secret8</div><input type="password" value="secret9" aria-label="Password">
    <input type="hidden" value="secret10"><select aria-label="Size"><option>secret11</option></select>`;
  const snap = snapshot();
  expect(snap.text).toContain('Title\n');
  expect(snap.text).toContain('Shown');
  expect(JSON.stringify(snap)).not.toContain('secret');
  expect(snap.elements.map((e) => e.name)).toEqual(['City', 'Notes', 'Body', 'Password', 'Size']);
});

it('caps elements and describes forms without trusting clobbered properties', () => {
  document.body.innerHTML = `
    <form role="search" action="/find" method="GET"><input type="search" name="action" aria-label="Q"><button>Go</button></form>`;
  expect(snapshot(1).elements).toHaveLength(1);
  const snap = snapshot();
  expect(find(snap, 'Q')).toMatchObject({ formMethod: 'get', formSearch: true, formFields: 1 });
  expect(find(snap, 'Q').formAction).toMatch(/\/find$/);
  expect(find(snap, 'Go')).toMatchObject({ tag: 'button', type: 'submit', submits: true });
});

describe('acting', () => {
  it('types into inputs through the native setter and fires input and change', () => {
    document.body.innerHTML = '<input aria-label="City">';
    const input = document.querySelector('input')!;
    // Like React, shadow the value property to track writes made by scripts.
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
    let tracked = '';
    Object.defineProperty(input, 'value', {
      get: () => native.get!.call(input),
      set: (v: string) => {
        tracked = v;
        native.set!.call(input, v);
      },
    });
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));
    expect(act(snapshot(), 'City', 'Rome')).toEqual({ ok: true });
    expect(input.value).toBe('Rome');
    expect(tracked).toBe('');
    expect(events).toEqual(['input', 'change']);
  });

  it('types into contenteditable, textarea and select', () => {
    document.body.innerHTML = `<div contenteditable="true" aria-label="Body">old</div><textarea aria-label="Notes"></textarea>
      <select aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select>`;
    const snap = snapshot();
    act(snap, 'Body', 'new');
    act(snap, 'Notes', 'note');
    act(snap, 'Size', 'Large');
    expect(document.querySelector('div')!.textContent).toBe('new');
    expect(document.querySelector('textarea')!.value).toBe('note');
    expect(document.querySelector('select')!.value).toBe('l');
  });

  it('refuses an element that changed, moved, vanished or belongs to another document', () => {
    document.body.innerHTML = '<a href="/a">Docs</a>';
    const snap = snapshot();
    const link = document.querySelector('a')!;
    let clicks = 0;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      clicks++;
    });
    const stale = { ok: false, error: 'stale_ref' };

    link.setAttribute('href', '/b');
    expect(act(snap, 'Docs')).toMatchObject(stale);
    link.setAttribute('href', '/a');
    history.replaceState(null, '', '/elsewhere');
    expect(act(snap, 'Docs')).toMatchObject(stale);
    history.replaceState(null, '', '/');
    link.style.display = 'none';
    expect(act(snap, 'Docs')).toMatchObject(stale);
    link.style.display = '';
    expect(clicks).toBe(0);
    expect(act(snap, 'Docs')).toEqual({ ok: true });
    expect(clicks).toBe(1);
    link.remove();
    expect(act(snap, 'Docs')).toMatchObject(stale);
    delete (globalThis as { __tillr?: unknown }).__tillr;
    expect(act(snap, 'Docs')).toMatchObject(stale);
  });

  it('keeps refs scoped to their snapshot', () => {
    document.body.innerHTML = '<a href="/a">Docs</a>';
    const first = snapshot();
    snapshot();
    expect(act(first, 'Docs')).toMatchObject({ error: 'stale_ref' });
  });
});

it('is self-contained, as executeScript only serializes the function', () => {
  document.body.innerHTML = '<a href="/a">Docs</a>';
  const copy = new Function(`return (${pageAgent.toString()})`)() as typeof pageAgent;
  expect(copy({ op: 'snapshot', offset: 0, pageChars: 10, maxElements: 5 })).toMatchObject({ ok: true });
});

describe('effective behaviour, not claimed attributes', () => {
  it.each([
    ['an unknown button type', '<form><button type="x" role="tab">Go</button></form>'],
    ['an uppercase type', '<form><button type="SUBMIT" role="tab">Go</button></form>'],
    ['a button outside its form', '<form id="f"></form><button form="f" type="bogus" aria-expanded="false">Go</button>'],
    ['a shadowed type property', '<form><button role="tab">Go</button></form>'],
    ['an image input', '<form><input type="IMAGE" alt="Go"></form>'],
  ])('sees that %s submits', (_name, html) => {
    document.body.innerHTML = html;
    const button = document.querySelector('button');
    if (button) Object.defineProperty(button, 'type', { value: 'button' });
    expect(find(snapshot(), 'Go').submits).toBe(true);
  });

  it('reads an unknown input type as text', () => {
    document.body.innerHTML = '<input type="bogus" aria-label="City">';
    expect(find(snapshot(), 'City').type).toBe('text');
  });

  it('counts the fields a form really submits', () => {
    document.body.innerHTML = '<form id="f"><input type="search" aria-label="Q"></form><input form="f" aria-label="Extra">';
    expect(find(snapshot(), 'Q').formFields).toBe(2);
  });

  it.each([
    ['a button holding a checkbox', '<button type="button" aria-label="X" aria-expanded="true"><input type="checkbox"></button>'],
    ['a checkbox inside a button', '<button type="button"><input type="checkbox" aria-label="X"></button>'],
    ['a link inside a summary', '<details><summary><a href="/a" aria-label="X">a</a></summary></details>'],
    ['a summary holding a link', '<details><summary aria-label="X"><a href="/a">a</a></summary></details>'],
    ['a link holding a button', '<a href="/a" aria-label="X"><button type="button">b</button></a>'],
  ])('marks %s as nested', (_name, html) => {
    document.body.innerHTML = html;
    expect(find(snapshot(), 'X').nested).toBe(true);
  });

  it('does not mark a labelled checkbox as nested', () => {
    document.body.innerHTML = '<label><input type="checkbox"> X</label>';
    expect(find(snapshot(), 'X').nested).toBe(false);
  });

  it('honours contenteditable="FALSE"', () => {
    document.body.innerHTML = '<div contenteditable="FALSE" aria-label="X">shown</div>';
    const snap = snapshot();
    expect(find(snap, 'X')).toMatchObject({ tag: 'div', editable: false });
    expect(snap.text).toContain('shown');
  });

  it('clicks an SVG element', () => {
    document.body.innerHTML = '<svg role="button" aria-label="X"></svg>';
    let clicks = 0;
    document.querySelector('svg')!.addEventListener('click', () => clicks++);
    expect(act(snapshot(), 'X')).toEqual({ ok: true });
    expect(clicks).toBe(1);
  });
});
