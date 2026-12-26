// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isGrantable, isSensitive } from '../src/browser/classify';
import type { Descriptor } from '../src/browser/page';
import { plainText } from '../src/browser/text';
import { element } from './browserFakes';

const context = { pageUrl: new URL('https://example.com/a'), daemonHost: '100.100.1.2' };
const link = (over: Partial<Descriptor> = {}) =>
  element({ tag: 'a', role: 'link', name: 'Docs', href: 'https://example.com/docs', ...over });
const field = (over: Partial<Descriptor> = {}) =>
  element({ tag: 'input', type: 'text', role: 'textbox', name: 'City', editable: true, ...over });
const search = field({ type: 'search', name: 'Search', formAction: 'https://example.com/s', formMethod: 'get', formFields: 1 });

describe('grantable actions', () => {
  it.each([
    ['a link', link()],
    ['a tab', element({ tag: 'button', type: 'button', role: 'tab', name: 'Details' })],
    ['a disclosure', element({ tag: 'button', type: 'button', role: 'button', name: 'More', toggle: true })],
    ['a summary', element({ tag: 'summary', role: 'button', name: 'More' })],
    ['a checkbox', element({ tag: 'input', type: 'checkbox', role: 'checkbox', name: 'Only new' })],
    ['a radio', element({ tag: 'input', type: 'radio', role: 'radio', name: 'Small' })],
  ])('covers %s', (_name, d) => {
    expect(isGrantable('click', d, context)).toBe(true);
  });

  it.each([
    ['a plain button', element({ tag: 'button', type: 'button', role: 'button', name: 'Go' })],
    ['a submit button', element({ tag: 'button', type: 'submit', role: 'button', name: 'More', submits: true, toggle: true })],
    ['an input button', element({ tag: 'input', type: 'button', role: 'button', name: 'Go' })],
    ['an input submit', element({ tag: 'input', type: 'submit', role: 'button', name: 'Go', submits: true })],
    ['a div with a role', element({ tag: 'div', role: 'link', name: 'Docs' })],
    ['a menu item', element({ tag: 'div', role: 'menuitem', name: 'Open' })],
    ['a link posing as a button', link({ role: 'button' })],
    ['a script link', link({ href: 'javascript:void(0)' })],
    ['an empty anchor', link({ href: 'https://example.com/a#' })],
    ['a download', link({ download: true })],
    ['a reset button', element({ tag: 'button', type: 'reset', role: 'tab', name: 'More' })],
    ['a nested link', link({ nested: true })],
    ['a nested checkbox', element({ tag: 'input', type: 'checkbox', role: 'checkbox', name: 'x', nested: true })],
  ])('does not cover %s', (_name, d) => {
    expect(isGrantable('click', d, context)).toBe(false);
  });

  it.each([
    'Send', 'Buy now', 'Pay', 'Checkout', 'Delete account', 'Publish', 'Confirm', 'Authorize app', 'Sign in', 'Sign out',
    'Log out', 'Download', 'Change password', 'Account settings', 'Removed items', 'Invia', 'Compra ora', 'Paga',
    'Elimina', 'Pubblica', 'Conferma', 'Autorizza', 'Accedi', 'Esci', 'Scarica', 'Il tuo account', 'Annulla iscrizione',
  ])('always asks for a link named "%s"', (name) => {
    expect(isGrantable('click', link({ name, hint: name }), context)).toBe(false);
  });

  it('judges destinations and hidden labels too', () => {
    expect(isGrantable('click', link({ href: 'https://example.com/account/deleteAll' }), context)).toBe(false);
    expect(isGrantable('click', link({ href: 'https://example.com/x?do=log%6Fut' }), context)).toBe(false);
    expect(isGrantable('click', link({ hint: 'Docs btn-purchase' }), context)).toBe(false);
  });

  it('covers ordinary typing and select', () => {
    expect(isGrantable('type', field(), context)).toBe(true);
    expect(isGrantable('type', element({ tag: 'textarea', role: 'textbox', name: 'Notes', editable: true }), context)).toBe(true);
    expect(isGrantable('type', element({ tag: 'contenteditable', role: 'textbox', name: 'Body', editable: true }), context)).toBe(true);
    expect(isGrantable('type', element({ tag: 'select', role: 'combobox', name: 'Size', editable: true }), context)).toBe(true);
  });

  it('covers submitting a same-site GET search form only', () => {
    const submit = { ...context, submit: true };
    expect(isGrantable('type', search, submit)).toBe(true);
    expect(isGrantable('type', { ...search, type: 'text', formFields: 2, formSearch: true }, submit)).toBe(true);
    for (const over of [
      { formMethod: 'post' },
      { formMethod: '' },
      { formAction: 'https://evil.test/s' },
      { formAction: 'http://127.0.0.1/s' },
      { formAction: '' },
      { type: 'text' },
      { formFields: 2 },
    ]) {
      expect(isGrantable('type', { ...search, ...over }, submit)).toBe(false);
    }
    expect(isGrantable('type', field(), submit)).toBe(false);
  });
});

describe('sensitive fields', () => {
  it.each([
    field({ type: 'password' }),
    field({ type: 'file' }),
    field({ type: 'hidden' }),
    field({ autocomplete: 'one-time-code' }),
    field({ autocomplete: 'cc-number' }),
    field({ autocomplete: 'section-a billing cc-csc' }),
    field({ autocomplete: 'current-password' }),
    field({ hint: 'cardNumber' }),
    field({ hint: 'CVV' }),
    field({ hint: 'IBAN' }),
    field({ hint: 'Numero di carta' }),
    field({ hint: 'Verification code' }),
    field({ hint: 'user_pwd' }),
  ])('refuses %o', (d) => {
    expect(isSensitive(d)).toBe(true);
    expect(isGrantable('type', d, context)).toBe(false);
  });

  it('accepts ordinary fields and links that merely mention them', () => {
    expect(isSensitive(field())).toBe(false);
    expect(isSensitive(link({ hint: 'Password help' }))).toBe(false);
  });
});

it('shows bidi and control characters instead of applying them', () => {
  expect(plainText('a‮b​\u0007\nc')).toBe('a\\u{202e}b\\u{200b}\\u{0007}\nc');
});
