import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { checkHost, type AgentType, type NotificationItem, type NotificationKind } from '@tillr/shared';

import { AGENT_ORDER } from './agents';

const CHANNEL_ID = 'tillr-agent-updates';
const TAP_DEDUPE_WINDOW_MS = 1500;
let channelCreated = false;
let nativeServiceActive = false;
// Bumped by every start and stop, so that a slow start cannot undo a later call.
let serviceGeneration = 0;
let initPromise: Promise<string> | null = null;

export interface NotificationTapTarget {
  notificationId?: string;
  sessionId?: string;
  conversationId?: string;
  scheduleId?: string;
  kind?: NotificationKind;
  agent: AgentType;
  cwd: string;
  projectName?: string;
}

export function isScheduleNotificationKind(kind?: NotificationKind): boolean {
  return kind === 'schedule_started' || kind === 'schedule_completed' || kind === 'schedule_failed';
}

/** A schedule asking for approval: a question that belongs to a schedule, not to a chat. */
export function isExternalApprovalNotification(item: {
  kind?: NotificationKind;
  scheduleId?: string;
  sessionId?: string;
}): boolean {
  return item.kind === 'question' && Boolean(item.scheduleId) && !item.sessionId;
}

export function notificationKindLabel(kind: NotificationKind): string {
  switch (kind) {
    case 'schedule_started':
      return 'Schedule started';
    case 'schedule_completed':
      return 'Schedule completed';
    case 'schedule_failed':
      return 'Schedule failed';
    case 'error':
      return 'Error';
    case 'question':
      return 'Question';
    case 'turn_complete':
      return 'Response ready';
  }
}

export function notificationKindSuffix(kind: NotificationKind): string {
  switch (kind) {
    case 'error':
      return ' (Error)';
    case 'question':
      return ' (Question)';
    case 'schedule_started':
      return ' (Schedule started)';
    case 'schedule_completed':
      return ' (Schedule completed)';
    case 'schedule_failed':
      return ' (Schedule failed)';
    case 'turn_complete':
      return '';
  }
}

export function formatNotificationTitle(item: NotificationItem): string {
  const approval = isExternalApprovalNotification(item);
  const suffix = approval ? ' (Approval needed)' : notificationKindSuffix(item.kind);
  if (approval || isScheduleNotificationKind(item.kind)) {
    return `Schedule · ${item.projectName || item.agent.toUpperCase()}${suffix}`;
  }
  return `${item.agent.toUpperCase()} · ${item.projectName}${suffix}`;
}

export function formatNotificationBody(item: NotificationItem): string {
  if (item.preview) return item.preview;
  if (isExternalApprovalNotification(item)) return 'A schedule is waiting for your approval.';
  switch (item.kind) {
    case 'error':
      return 'Agent encountered an error.';
    case 'question':
      return 'Agent is waiting for your choice.';
    case 'schedule_started':
      return 'Scheduled job started.';
    case 'schedule_completed':
      return 'Scheduled job completed.';
    case 'schedule_failed':
      return 'Scheduled job failed.';
    case 'turn_complete':
      return 'Response ready.';
  }
}

interface TillrNotificationsPlugin {
  startService(options: {
    host: string;
    port: number;
    token: string;
    scheme?: 'http' | 'https';
    allowInsecure?: boolean;
  }): Promise<{ running: boolean }>;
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
  scheme?: 'http' | 'https';
  allowInsecure?: boolean;
}): Promise<boolean> {
  // Stopping also keeps a running service from staying on the previous daemon.
  const policy = checkHost(config.host, config.scheme);
  if (policy === 'forbidden' || (policy === 'needs-consent' && config.allowInsecure !== true)) {
    await stopBackgroundNotificationService();
    return false;
  }
  const generation = ++serviceGeneration;
  if (!isNativeNotificationsAvailable()) {
    nativeServiceActive = false;
    return false;
  }
  try {
    await initNotifications();
    if (generation !== serviceGeneration) return false;
    const { host, port, token, scheme, allowInsecure } = config;
    const res = await TillrNotifications.startService({ host, port, token, scheme, allowInsecure });
    if (generation !== serviceGeneration) return false;
    nativeServiceActive = Boolean(res?.running);
    return nativeServiceActive;
  } catch {
    nativeServiceActive = false;
    return false;
  }
}

export async function stopBackgroundNotificationService(): Promise<void> {
  serviceGeneration++;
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
  const rawAgent = obj.agent;
  const rawKind = obj.kind;
  const kind: NotificationKind | undefined =
    typeof rawKind === 'string' &&
    (rawKind === 'turn_complete' ||
      rawKind === 'error' ||
      rawKind === 'question' ||
      rawKind === 'schedule_started' ||
      rawKind === 'schedule_completed' ||
      rawKind === 'schedule_failed')
      ? rawKind
      : undefined;
  const scheduleId =
    typeof obj.scheduleId === 'string' && obj.scheduleId.length > 0 ? obj.scheduleId : undefined;
  const isSchedule = Boolean(scheduleId || isScheduleNotificationKind(kind));

  const validAgent =
    typeof rawAgent === 'string' && AGENT_ORDER.includes(rawAgent as AgentType)
      ? (rawAgent as AgentType)
      : isSchedule
        ? 'native'
        : null;
  if (!validAgent) return null;

  const rawCwd = obj.cwd;
  const cwd =
    typeof rawCwd === 'string' && rawCwd.trim().length > 0
      ? rawCwd
      : isSchedule
        ? ''
        : null;
  if (cwd === null) return null;

  const target: NotificationTapTarget = { agent: validAgent, cwd };
  if (typeof obj.notificationId === 'string' && obj.notificationId.length > 0) {
    target.notificationId = obj.notificationId;
  }
  if (typeof obj.sessionId === 'string' && obj.sessionId.length > 0) {
    target.sessionId = obj.sessionId;
  }
  if (typeof obj.conversationId === 'string' && obj.conversationId.length > 0) {
    target.conversationId = obj.conversationId;
  }
  if (scheduleId) {
    target.scheduleId = scheduleId;
  }
  if (kind) {
    target.kind = kind;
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
      target.scheduleId ?? '',
      target.kind ?? '',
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

    const title = formatNotificationTitle(item);
    const body = formatNotificationBody(item);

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
            ...(item.scheduleId ? { scheduleId: item.scheduleId } : {}),
            ...(isScheduleNotificationKind(item.kind) || isExternalApprovalNotification(item)
              ? { kind: item.kind }
              : {}),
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
