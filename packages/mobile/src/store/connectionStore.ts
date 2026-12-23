import { Preferences } from '@capacitor/preferences';
import type { ConnectionConfig } from '../api/client';

const STORAGE_KEY = 'tillr_connection_config';
const LEGACY_STORAGE_KEY = 'shellgui_connection_config';

function parseConfig(value: string | null | undefined): ConnectionConfig | null {
  if (!value) return null;
  const parsed = JSON.parse(value) as Partial<ConnectionConfig>;
  if (parsed.host && parsed.port && parsed.token) {
    return { host: parsed.host, port: Number(parsed.port), token: parsed.token };
  }
  return null;
}

export async function loadConnectionConfig(): Promise<ConnectionConfig | null> {
  try {
    const { value } = await Preferences.get({ key: STORAGE_KEY });
    if (value) return parseConfig(value);
    const legacy = await Preferences.get({ key: LEGACY_STORAGE_KEY });
    if (!legacy.value) return null;
    const config = parseConfig(legacy.value);
    if (config) {
      // Migrate on read: write the new key, then drop the old one.
      await Preferences.set({ key: STORAGE_KEY, value: JSON.stringify(config) });
      await Preferences.remove({ key: LEGACY_STORAGE_KEY });
    }
    return config;
  } catch {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw) as ConnectionConfig;
      const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (!legacy) return null;
      const config = JSON.parse(legacy) as ConnectionConfig;
      window.localStorage.setItem(STORAGE_KEY, legacy);
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      return config;
    } catch {
      return null;
    }
  }
}

export async function saveConnectionConfig(config: ConnectionConfig): Promise<void> {
  const serialized = JSON.stringify(config);
  try {
    await Preferences.set({ key: STORAGE_KEY, value: serialized });
  } catch {
    window.localStorage.setItem(STORAGE_KEY, serialized);
  }
}
