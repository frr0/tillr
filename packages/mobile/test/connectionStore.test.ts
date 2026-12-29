import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Preferences } from '@capacitor/preferences';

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

  it('returns null for corrupt or incomplete Preferences values without touching localStorage', async () => {
    store.set('tillr_connection_config', '{not json');
    expect(await loadConnectionConfig()).toBeNull();
    store.set('tillr_connection_config', JSON.stringify({ host: 'h' }));
    expect(await loadConnectionConfig()).toBeNull();
    store.clear();
    store.set('shellgui_connection_config', '{not json');
    expect(await loadConnectionConfig()).toBeNull();
    expect(store.has('tillr_connection_config')).toBe(false);
    store.set('shellgui_connection_config', JSON.stringify({ host: 'h', port: 1 }));
    expect(await loadConnectionConfig()).toBeNull();
    expect(store.has('tillr_connection_config')).toBe(false);
  });

  describe('localStorage fallback', () => {
    const ls = new Map<string, string>();
    const storage = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => void ls.set(k, v),
      removeItem: (k: string) => void ls.delete(k),
      clear: () => ls.clear(),
    };
    beforeEach(() => {
      ls.clear();
      vi.stubGlobal('localStorage', storage);
      vi.stubGlobal('window', { localStorage: storage });
      vi.mocked(Preferences.get).mockRejectedValueOnce(new Error('unavailable'));
    });
    afterEach(() => vi.unstubAllGlobals());

    it('migrates a legacy value, coercing the port', async () => {
      window.localStorage.setItem(
        'shellgui_connection_config',
        JSON.stringify({ host: 'h', port: '7890', token: 't' }),
      );
      expect(await loadConnectionConfig()).toEqual({ host: 'h', port: 7890, token: 't' });
      expect(window.localStorage.getItem('shellgui_connection_config')).toBeNull();
      expect(JSON.parse(window.localStorage.getItem('tillr_connection_config')!)).toEqual({
        host: 'h',
        port: 7890,
        token: 't',
      });
    });

    it('rejects malformed JSON under the current key', async () => {
      window.localStorage.setItem('tillr_connection_config', '{bad');
      expect(await loadConnectionConfig()).toBeNull();
    });

    it('never migrates an incomplete legacy value', async () => {
      window.localStorage.setItem('shellgui_connection_config', JSON.stringify({ host: 'h' }));
      expect(await loadConnectionConfig()).toBeNull();
      expect(window.localStorage.getItem('tillr_connection_config')).toBeNull();
    });

    it('returns null when localStorage throws as well', async () => {
      const throwing = {
        ...storage,
        getItem: () => {
          throw new Error('SecurityError');
        },
      };
      vi.stubGlobal('window', { localStorage: throwing });
      expect(await loadConnectionConfig()).toBeNull();
    });
  });
});

describe('connectionStore scheme fields', () => {
  beforeEach(() => store.clear());

  it('keeps scheme and allowInsecure', async () => {
    const cfg = { host: '192.168.1.2', port: 443, token: 't', scheme: 'https' as const, allowInsecure: true };
    await saveConnectionConfig(cfg);
    expect(await loadConnectionConfig()).toEqual(cfg);
  });

  it('treats an unknown scheme as no config', async () => {
    await saveConnectionConfig({ host: 'h', port: 1, token: 't', scheme: 'ftp' as never });
    expect(await loadConnectionConfig()).toBeNull();
  });
});
