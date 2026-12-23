import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: store.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      store.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      store.delete(key);
    }),
  },
}));

import { loadConnectionConfig, saveConnectionConfig } from '../src/store/connectionStore';

const cfg = { host: '100.1.2.3', port: 7890, token: 'tok' };

describe('connectionStore', () => {
  beforeEach(() => store.clear());

  it('saves under the tillr key', async () => {
    await saveConnectionConfig(cfg);
    expect(store.has('tillr_connection_config')).toBe(true);
    expect(await loadConnectionConfig()).toEqual(cfg);
  });

  it('falls back to the legacy shellgui key and migrates it', async () => {
    store.set('shellgui_connection_config', JSON.stringify(cfg));
    expect(await loadConnectionConfig()).toEqual(cfg);
    expect(store.get('tillr_connection_config')).toBe(JSON.stringify(cfg));
    expect(store.has('shellgui_connection_config')).toBe(false);
  });

  it('returns null when nothing is stored', async () => {
    expect(await loadConnectionConfig()).toBeNull();
  });
});
