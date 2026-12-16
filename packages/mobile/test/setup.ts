import '@testing-library/jest-dom/vitest';

// jsdom has no canvas; xterm.js probes it at import time. Return null like a canvas-less browser.
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: () => null,
});
