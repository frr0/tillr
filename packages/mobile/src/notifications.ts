import { App as CapacitorApp } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { AgentType } from '@shellgui/shared';

const CHANNEL_ID = 'helm-agent-updates';
let channelCreated = false;

async function ensureChannel(): Promise<void> {
  if (channelCreated) return;
  await LocalNotifications.createChannel({
    id: CHANNEL_ID,
    name: 'Agent Responses',
    description: 'Notifications when agy or claude finishes a turn',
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

export async function initNotifications(): Promise<string> {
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
  }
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
            title: 'Helm · Test',
            body: 'Notifications are working! You will be alerted when an agent finishes.',
            channelId: CHANNEL_ID,
            smallIcon: 'ic_stat_helm',
          },
        ],
      }).catch(() => {});
    }, delaySeconds * 1000);

    return { ok: true, message: `Firing in ${delaySeconds}s — lock screen or switch apps to see it.` };
  } catch (err) {
    return { ok: false, message: (err as Error).message || 'Notification failed' };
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
          smallIcon: 'ic_stat_helm',
        },
      ],
    });
  } catch {
    // Ignore when running outside native Android.
  }
}
