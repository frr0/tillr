import { useEffect, type RefObject } from 'react';

/** Scrolls a just-opened form into view and focuses its first editable field. */
export function useReveal(ref: RefObject<HTMLFormElement | null>, signal?: unknown) {
  useEffect(() => {
    const form = ref.current;
    if (!form) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    form.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
    form.querySelector<HTMLElement>('input:not([readonly]), select, textarea')?.focus({ preventScroll: true });
  }, [ref, signal]);
}
