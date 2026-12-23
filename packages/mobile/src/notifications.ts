import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { AgentType, NotificationItem } from '@tillr/shared';

import { AGENT_ORDER } from './agents';

const CHANNEL_ID = 'tillr-agent-updates';
const TAP_DEDUPE_WINDOW_MS = 1500;
let channelCreated = false;
let nativeServiceActive = false;
let initPromise: Promise<string> | null = null;

export interface NotificationTapTarget {
  notificationId?: string;
  sessionId?: string;
  conversationId?: string;
  agent: AgentType;
  cwd: string;
  projectName?: string;
}

interface TillrNotificationsPlugin {
  startService(options: { host: string; port: number; token: string }): Promise<{ running: boolean }>;
  stopService(): Promise<void>;
  setAppState(options: {
    inForeground: boolean;
    activeSessionId?: string | null;
    activeConversationId?: string | null;
  }): Promise<void>;
  consumePendingTap(): Promise<{ target: NotificationTapTarget | null }>;
  isServiceRunning(): Promise<{ running: boolean }>;
  addListener(
    eventName: 'notificationTapped',
    listenerFunc: (target: NotificationTapTarget) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

const TillrNotifications = registerPlugin<TillrNotificationsPlugin>('TillrNotifications');

function isNativeNotificationsAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('TillrNotifications');
  } catch {
    return false;
  }
}

export function isNativeNotificationServiceActive(): boolean {
  return nativeServiceActive;
}

export async function startBackgroundNotificationService(config: {
  host: string;
  port: number;
  token: string;
}): Promise<boolean> {
  if (!isNativeNotificationsAvailable()) {
    nativeServiceActive = false;
    return false;
  }
  try {
    await initNotifications();
    const res = await TillrNotifications.startService(config);
    nativeServiceActive = Boolean(res?.running);
    return nativeServiceActive;
  } catch {
    nativeServiceActive = false;
    return false;
  }
}

export async function stopBackgroundNotificationService(): Promise<void> {
  nativeServiceActive = false;
  if (!isNativeNotificationsAvailable()) return;
  try {
    await TillrNotifications.stopService();
  } catch {
    // Ignore when running outside native Android.
  }
}

export async function syncNotificationAppState(state: {
  inForeground: boolean;
  activeSessionId?: string | null;
  activeConversationId?: string | null;
}): Promise<void> {
  if (!isNativeNotificationsAvailable()) return;
  try {
    await TillrNotifications.setAppState(state);
  } catch {
    // Ignore when running outside native Android.
  }
}

export function extractTapTarget(raw: unknown): NotificationTapTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const agent = obj.agent;
  if (typeof agent !== 'string' || !AGENT_ORDER.includes(agent as AgentType)) return null;
  const cwd = obj.cwd;
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null;

  const target: NotificationTapTarget = { agent: agent as AgentType, cwd };
  if (typeof obj.notificationId === 'string' && obj.notificationId.length > 0) {
    target.notificationId = obj.notificationId;
  }
  if (typeof obj.sessionId === 'string' && obj.sessionId.length > 0) {
    target.sessionId = obj.sessionId;
  }
  if (typeof obj.conversationId === 'string' && obj.conversationId.length > 0) {
    target.conversationId = obj.conversationId;
  }
  if (typeof obj.projectName === 'string' && obj.projectName.length > 0) {
    target.projectName = obj.projectName;
  }
  return target;
}

export function registerNotificationTapListener(
  onTap: (target: NotificationTapTarget) => void,
): () => void {
  let cancelled = false;
  const handles: Array<{ remove: () => Promise<void> }> = [];
  let lastKey = '';
  let lastTime = 0;

  const emit = (raw: unknown) => {
    if (cancelled) return;
    const target = extractTapTarget(raw);
    if (!target) return;
    const key = [
      target.notificationId ?? '',
      target.sessionId ?? '',
      target.conversationId ?? '',
      target.agent,
      target.cwd,
    ].join('|');
    const now = Date.now();
    if (key === lastKey && now - lastTime < TAP_DEDUPE_WINDOW_MS) {
      return;
    }
    lastKey = key;
    lastTime = now;
    onTap(target);
  };

  const trackHandle = (promise: Promise<{ remove: () => Promise<void> }>) => {
    promise
      .then((handle) => {
        if (cancelled) {
          handle.remove().catch(() => {});
        } else {
          handles.push(handle);
        }
      })
      .catch(() => {});
  };

  if (isNativeNotificationsAvailable()) {
    try {
      trackHandle(
        TillrNotifications.addListener('notificationTapped', (target) => {
          emit(target);
        }),
      );
      TillrNotifications.consumePendingTap()
        .then((res) => {
          if (res?.target) emit(res.target);
        })
        .catch(() => {});
    } catch {
      // Ignore listener setup failures outside native Android.
    }
  }

  try {
    trackHandle(
      LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
        emit(event?.notification?.extra);
      }),
    );
  } catch {
    // Ignore listener setup failures outside native Android.
  }

  return () => {
    cancelled = true;
    for (const handle of handles.splice(0)) {
      handle.remove().catch(() => {});
    }
  };
}

export function notificationIntId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 2147483646 + 1;
}

export async function isAppInForeground(): Promise<boolean> {
  let inForeground = typeof document !== 'undefined' ? !document.hidden : true;
  try {
    const state = await CapacitorApp.getState();
    inForeground = state.isActive;
  } catch {
    // Fallback to document.hidden.
  }
  return inForeground;
}

async function ensureChannel(): Promise<void> {
  if (channelCreated) return;
  await LocalNotifications.createChannel({
    id: CHANNEL_ID,
    name: 'Agent Responses',
    description: 'Notifications when an agent finishes a turn',
    importance: 4,
    visibility: 1,
    vibration: true,
  });
  channelCreated = true;
}

export async function getNotificationPermission(): Promise<string> {
  try {
    const perm = await LocalNotifications.checkPermissions();
    return perm.display;
  } catch {
    return 'unavailable';
  }
}

export function initNotifications(): Promise<string> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      let perm = await LocalNotifications.checkPermissions();
      if (perm.display !== 'granted') {
        perm = await LocalNotifications.requestPermissions();
      }
      if (perm.display === 'granted') {
        await ensureChannel();
      }
      return perm.display;
    } catch {
      return 'unavailable';
    } finally {
      initPromise = null;
    }
  })();
  return initPromise;
}

export async function sendTestNotification(delaySeconds = 3): Promise<{ ok: boolean; message: string }> {
  try {
    const status = await initNotifications();
    if (status !== 'granted') {
      return { ok: false, message: `Permission "${status}". Enable notifications in Android Settings.` };
    }
    await ensureChannel();

    // Use immediate NotificationManager delivery after a JS delay (avoids Android 14+ SCHEDULE_EXACT_ALARM restriction)
    setTimeout(() => {
      LocalNotifications.schedule({
        notifications: [
          {
            id: Math.floor(Date.now() % 2147483647),
            title: 'tillr · Test',
            body: 'Notifications are working! You will be alerted when an agent finishes.',
            channelId: CHANNEL_ID,
            smallIcon: 'ic_stat_tillr',
          },
        ],
      }).catch(() => {});
    }, delaySeconds * 1000);

    return { ok: true, message: `Firing in ${delaySeconds}s — lock screen or switch apps to see it.` };
  } catch (err) {
    return { ok: false, message: (err as Error).message || 'Notification failed' };
  }
}

export async function showSyncedNotification(
  item: NotificationItem,
  viewingSameChat: boolean,
): Promise<void> {
  if (nativeServiceActive) return;
  try {
    const inForeground = await isAppInForeground();
    if (inForeground && viewingSameChat) return;

    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') return;
    await ensureChannel();

    const suffix =
      item.kind === 'error' ? ' (Error)' : item.kind === 'question' ? ' (Question)' : '';
    const title = `${item.agent.toUpperCase()} · ${item.projectName}${suffix}`;
    const body =
      item.preview ||
      (item.kind === 'error'
        ? 'Agent encountered an error.'
        : item.kind === 'question'
          ? 'Agent is waiting for your choice.'
          : 'Response ready.');

    await LocalNotifications.schedule({
      notifications: [
        {
          id: notificationIntId(item.id),
          title,
          body,
          channelId: CHANNEL_ID,
          smallIcon: 'ic_stat_tillr',
          extra: {
            notificationId: item.id,
            sessionId: item.sessionId,
            conversationId: item.conversationId,
            agent: item.agent,
            cwd: item.cwd,
            projectName: item.projectName,
          },
        },
      ],
    });
  } catch {
    // Ignore when running outside native Android.
  }
}

export async function dismissSyncedNotifications(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    await LocalNotifications.removeDeliveredNotifications({
      notifications: ids.map((id) => ({ id: notificationIntId(id), title: '', body: '' })),
    });
  } catch {
    // Ignore when running outside native Android.
  }
}

export async function notifyTurnFinished(params: {
  agent: AgentType;
  projectName: string;
  preview?: string;
  isError?: boolean;
}): Promise<void> {
  try {
    let inForeground = typeof document !== 'undefined' ? !document.hidden : true;
    try {
      const state = await CapacitorApp.getState();
      inForeground = state.isActive;
    } catch {
      // Fallback to document.hidden.
    }
    if (inForeground) return;

    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') return;
    await ensureChannel();

    const title = params.isError
      ? `${params.agent.toUpperCase()} · ${params.projectName} (Error)`
      : `${params.agent.toUpperCase()} · ${params.projectName}`;
    const cleanPreview = (params.preview ?? '').replace(/\s+/g, ' ').trim();
    const body =
      cleanPreview.length > 120
        ? cleanPreview.slice(0, 117) + '...'
        : cleanPreview || (params.isError ? 'Agent encountered an error.' : 'Response ready.');

    await LocalNotifications.schedule({
      notifications: [
        {
          id: Math.floor(Date.now() % 2147483647),
          title,
          body,
          channelId: CHANNEL_ID,
          smallIcon: 'ic_stat_tillr',
        },
      ],
    });
  } catch {
    // Ignore when running outside native Android.
  }
}
