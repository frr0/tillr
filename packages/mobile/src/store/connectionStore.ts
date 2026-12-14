import { Preferences } from '@capacitor/preferences';
import type { ConnectionConfig } from '../api/client';

const STORAGE_KEY = 'shellgui_connection_config';

export async function loadConnectionConfig(): Promise<ConnectionConfig | null> {
  try {
    const { value } = await Preferences.get({ key: STORAGE_KEY });
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<ConnectionConfig>;
    if (parsed.host && parsed.port && parsed.token) {
      return { host: parsed.host, port: Number(parsed.port), token: parsed.token };
    }
  } catch {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      try {
        return JSON.parse(raw) as ConnectionConfig;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function saveConnectionConfig(config: ConnectionConfig): Promise<void> {
  const serialized = JSON.stringify(config);
  try {
    await Preferences.set({ key: STORAGE_KEY, value: serialized });
  } catch {
    window.localStorage.setItem(STORAGE_KEY, serialized);
  }
}
