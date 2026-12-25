// Replaced at bundle time (esbuild `define`); falls back to the dev version.
declare const __TILLR_VERSION__: string | undefined;

export const DAEMON_VERSION: string = typeof __TILLR_VERSION__ === 'string' ? __TILLR_VERSION__ : '0.2.0-beta.1';
