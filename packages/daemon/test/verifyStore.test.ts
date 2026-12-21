import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VerifyStore } from '../src/verifyStore.js';

describe('VerifyStore', () => {
  it('persists project checks and suggests existing package scripts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shellgui-verify-'));
    try {
      const project = path.join(root, 'project');
      await fs.mkdir(project);
      await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({
        scripts: { test: 'vitest', lint: 'eslint .', build: 'tsc' },
      }));
      const store = new VerifyStore(path.join(root, 'verify.json'));
      expect(await store.get(project)).toMatchObject({
        checks: [], defaultEnabled: false,
        suggestions: [
          { command: 'npm test' },
          { command: 'npm run lint' },
          { command: 'npm run build' },
        ],
      });
      await store.set(project, {
        checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true,
      });
      expect(await new VerifyStore(path.join(root, 'verify.json')).get(project)).toMatchObject({
        checks: [{ command: 'npm test', enabled: true }], defaultEnabled: true,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
