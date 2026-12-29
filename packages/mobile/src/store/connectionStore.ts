import { Preferences } from '@capacitor/preferences';
import type { ConnectionConfig } from '../api/client';

const STORAGE_KEY = 'tillr_connection_config';
const LEGACY_STORAGE_KEY = 'shellgui_connection_config';

function parseConfig(value: string | null | undefined): ConnectionConfig | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ConnectionConfig> | null;
    if (parsed && parsed.host && parsed.port && parsed.token) {
      const { scheme, allowInsecure } = parsed;
      // Never downgrade an unknown scheme to http.
      if (scheme !== undefined && scheme !== 'http' && scheme !== 'https') return null;
      return {
        host: parsed.host,
        port: Number(parsed.port),
        token: parsed.token,
        ...(scheme ? { scheme } : {}),
        ...(allowInsecure === true ? { allowInsecure } : {}),
      };
    }
  } catch {
    // corrupt JSON: treat as missing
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
      // Migrate on read: write the validated config under the new key, then drop the old one.
      await Preferences.set({ key: STORAGE_KEY, value: JSON.stringify(config) });
      await Preferences.remove({ key: LEGACY_STORAGE_KEY });
    }
    return config;
  } catch {
    // Preferences unavailable (e.g. plain browser): use localStorage.
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) return parseConfig(raw);
      const legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      const config = parseConfig(legacy);
      if (config) {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
        window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
      return config;
    } catch {
      // localStorage unavailable too (restricted WebView, quota): treat as not configured.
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
