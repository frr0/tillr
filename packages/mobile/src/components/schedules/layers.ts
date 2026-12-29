import { useEffect, useRef } from 'react';

// Dismissable schedule layers (pages and menus), topmost last. Escape and Android back
// always act on the topmost one only.
const layers: Array<{ dismiss: () => void }> = [];

/** Dismisses the topmost layer. Returns false when none is open. */
export function dismissTopLayer(): boolean {
  const top = layers[layers.length - 1];
  top?.dismiss();
  return Boolean(top);
}

// Nested layers must not mount active in the same commit as their parent: effects run bottom-up.
export function useDismissLayer(active: boolean, onDismiss: () => void): void {
  const ref = useRef(onDismiss);
  ref.current = onDismiss;

  useEffect(() => {
    if (!active) return;
    const layer = { dismiss: () => ref.current() };
    layers.push(layer);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && layers[layers.length - 1] === layer) {
        e.preventDefault();
        layer.dismiss();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const idx = layers.indexOf(layer);
      if (idx >= 0) layers.splice(idx, 1);
    };
  }, [active]);
}
