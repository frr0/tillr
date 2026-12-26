import fs from 'node:fs';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { buildManifest } from './manifest';

const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'tillr-manifest',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'manifest.json',
          source: `${JSON.stringify(buildManifest(pkg.version), null, 2)}\n`,
        });
      },
    },
  ],
  build: {
    target: 'es2022',
    rollupOptions: {
      input: { sidepanel: 'sidepanel.html', background: 'src/background.ts' },
      output: {
        // The manifest refers to the service worker by a fixed name.
        entryFileNames: (chunk) => (chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js'),
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
});
