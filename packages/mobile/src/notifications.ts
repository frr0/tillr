import { App as CapacitorApp } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { AgentType } from '@shellgui/shared';

const CHANNEL_ID = 'helm-agent-updates';
let channelCreated = false;

export async function initNotifications(): Promise<void> {
  try {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') {
      await LocalNotifications.requestPermissions();
    }
    if (!channelCreated) {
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
  } catch {
    // Ignored in browser/test environments where Capacitor native plugin is unavailable.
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
        },
      ],
    });
  } catch {
    // Ignore when running outside native Android.
  }
}
