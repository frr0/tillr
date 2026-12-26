/** What a click or a text entry could do, decided from the element's descriptor. */
import { checkUrl, siteOf } from './urlRules';
import type { Descriptor } from './page';

const RISKY_WORDS = [
  // English
  'send', 'submit', 'post', 'publish', 'buy', 'purchase', 'pay', 'payment', 'checkout', 'check out', 'order',
  'subscribe', 'unsubscribe', 'donate', 'transfer', 'withdraw', 'book', 'reserve', 'delete', 'remove', 'erase',
  'destroy', 'discard', 'cancel', 'revoke', 'reset', 'deactivate', 'disable', 'enable', 'confirm', 'accept',
  'agree', 'approve', 'authorize', 'authorise', 'allow', 'grant', 'consent', 'sign', 'signin', 'signout', 'signup',
  'log in', 'log out', 'log off', 'login', 'logout', 'logoff', 'register', 'download', 'install', 'upload',
  'account', 'password', 'share', 'invite', 'merge', 'deploy', 'save', 'update', 'apply',
  // Italian
  'invia', 'inviare', 'spedisci', 'pubblica', 'compra', 'comprare', 'acquista', 'acquistare', 'paga', 'pagare',
  'pagamento', 'ordina', 'ordinare', 'abbonati', 'abbonamento', 'iscriviti', 'disiscriviti', 'iscrizione',
  'dona', 'trasferisci', 'preleva', 'prenota', 'elimina', 'eliminare', 'cancella', 'cancellare', 'rimuovi',
  'annulla', 'revoca', 'ripristina', 'disattiva', 'attiva', 'conferma', 'confermare', 'accetta', 'accetto',
  'acconsenti', 'approva', 'autorizza', 'consenti', 'firma', 'accedi', 'accesso', 'esci', 'entra',
  'disconnetti', 'registrati', 'scarica', 'installa', 'carica', 'profilo', 'condividi', 'invita', 'salva',
  'aggiorna', 'applica',
];
const RISKY = new RegExp(`\\b(${RISKY_WORDS.join('|')})(s|es|d|ed|ing)?\\b`);

/** Splits camelCase, URL and identifier punctuation into words. */
function words(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep the raw form.
  }
  return decoded.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
}

export const soundsRisky = (...values: (string | undefined)[]) => values.some((v) => !!v && RISKY.test(words(v)));

const TEXT_TYPES = ['text', 'search', 'email', 'tel', 'url', 'number'];
const SENSITIVE_HINT =
  /\b(pass ?word|passwd|pwd|passcode|otp|one time|verification code|security code|codice di (verifica|sicurezza)|card ?(number|no|num)|cc ?(num|number|cvc|csc|exp)|credit card|debit card|numero (di |della )?carta|carta di credito|cvc|cvv|iban|expir\w*|scadenza|pin)\b/;

export function isSensitive(d: Descriptor): boolean {
  if (['password', 'file', 'hidden'].includes(d.type)) return true;
  if (/(^|\s)(cc-|one-time-code|current-password|new-password|transaction-)/.test(d.autocomplete)) return true;
  return d.editable && SENSITIVE_HINT.test(words(d.hint));
}

export const isTextField = (d: Descriptor) =>
  d.tag === 'textarea' || d.tag === 'contenteditable' || (d.tag === 'input' && TEXT_TYPES.includes(d.type));

export interface ActionContext {
  pageUrl: URL;
  daemonHost: string;
  submit?: boolean;
}

function sameSite(target: string, context: ActionContext): boolean {
  const url = checkUrl(target, context.daemonHost);
  return !!url && siteOf(url) === siteOf(context.pageUrl);
}

/** True only for actions that "allow on this site" may cover. Anything unrecognized is not. */
export function isGrantable(kind: 'click' | 'type', d: Descriptor, context: ActionContext): boolean {
  if (soundsRisky(d.name, d.hint, d.href, d.formAction) || isSensitive(d) || d.download || d.nested) return false;
  if (kind === 'type') {
    if (context.submit) {
      const search = d.formSearch || (d.formFields === 1 && d.type === 'search');
      return d.tag === 'input' && isTextField(d) && search && d.formMethod === 'get' && sameSite(d.formAction, context);
    }
    return d.tag === 'select' || isTextField(d);
  }
  if (d.tag === 'a') {
    if (d.role !== 'link' && d.role !== 'tab') return false;
    // A bare "#" is usually a button in disguise.
    return /^https?:/.test(d.href) && !d.href.endsWith('#');
  }
  if (d.tag === 'summary') return true;
  if (d.tag === 'select') return true;
  if (d.tag === 'input') return d.type === 'checkbox' || d.type === 'radio';
  if (d.tag === 'button') return !d.submits && d.type !== 'reset' && (d.toggle || d.role === 'tab');
  return false;
}
