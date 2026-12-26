import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tests that run git or spawn processes can exceed the 5 s default on Windows runners.
    testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
    setupFiles: ['./test/setup/isolateHome.ts'],
  },
});
