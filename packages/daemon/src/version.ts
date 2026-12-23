// Replaced at bundle time (esbuild `define`); falls back to the dev version.
declare const __HELM_VERSION__: string | undefined;

export const DAEMON_VERSION: string = typeof __HELM_VERSION__ === 'string' ? __HELM_VERSION__ : '0.1.0';
