import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { NotificationItem } from '@tillr/shared';

const mocks = vi.hoisted(() => {
  const localAddListener = vi.fn();
  const localCheckPermissions = vi.fn();
  const localRequestPermissions = vi.fn();
  const localCreateChannel = vi.fn();
  const localSchedule = vi.fn();
  const localRemoveDelivered = vi.fn();

  const nativeStartService = vi.fn();
  const nativeStopService = vi.fn();
  const nativeSetAppState = vi.fn();
  const nativeConsumePendingTap = vi.fn();
  const nativeIsServiceRunning = vi.fn();
  const nativeAddListener = vi.fn();

  const isNativePlatform = vi.fn(() => false);
  const isPluginAvailable = vi.fn(() => false);

  const appGetState = vi.fn();
  const appAddListener = vi.fn();
  const appMinimizeApp = vi.fn();

  const loadConnectionConfig = vi.fn();
  const saveConnectionConfig = vi.fn();

  const clientMethods = {
    listConversations: vi.fn(),
    listProjects: vi.fn(),
    health: vi.fn(),
    getQuota: vi.fn(),
    getConversation: vi.fn(),
    createSession: vi.fn(),
    markNotificationsRead: vi.fn(),
    connectNotifications: vi.fn(),
    createProject: vi.fn(),
    listModels: vi.fn(),
    getExtensions: vi.fn(),
    toggleExtension: vi.fn(),
  };

  return {
    localAddListener,
    localCheckPermissions,
    localRequestPermissions,
    localCreateChannel,
    localSchedule,
    localRemoveDelivered,
    nativeStartService,
    nativeStopService,
    nativeSetAppState,
    nativeConsumePendingTap,
    nativeIsServiceRunning,
    nativeAddListener,
    isNativePlatform,
    isPluginAvailable,
    appGetState,
    appAddListener,
    appMinimizeApp,
    loadConnectionConfig,
    saveConnectionConfig,
    clientMethods,
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: mocks.isNativePlatform,
    isPluginAvailable: mocks.isPluginAvailable,
  },
  registerPlugin: () => ({
    startService: mocks.nativeStartService,
    stopService: mocks.nativeStopService,
    setAppState: mocks.nativeSetAppState,
    consumePendingTap: mocks.nativeConsumePendingTap,
    isServiceRunning: mocks.nativeIsServiceRunning,
    addListener: mocks.nativeAddListener,
  }),
}));

vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: mocks.localCheckPermissions,
    requestPermissions: mocks.localRequestPermissions,
    createChannel: mocks.localCreateChannel,
    schedule: mocks.localSchedule,
    removeDeliveredNotifications: mocks.localRemoveDelivered,
    addListener: mocks.localAddListener,
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    getState: mocks.appGetState,
    addListener: mocks.appAddListener,
    minimizeApp: mocks.appMinimizeApp,
  },
}));

vi.mock('../src/store/connectionStore', () => ({
  loadConnectionConfig: mocks.loadConnectionConfig,
  saveConnectionConfig: mocks.saveConnectionConfig,
}));

vi.mock('../src/api/client', () => ({
  TillrClient: vi.fn(() => mocks.clientMethods),
}));

vi.mock('../src/screens/ChatScreen', () => ({
  ChatScreen: (props: {
    sessionId: string;
    agent: string;
    cwd: string;
    title: string;
    projectCwd?: string;
    initialMessages: Array<{ text: string }>;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'chat-screen', 'data-project-cwd': props.projectCwd },
      `${props.agent}:${props.sessionId}:${props.title}:${props.cwd}:${props.initialMessages.length}`,
    ),
}));

vi.mock('../src/screens/NewChatPage', () => ({
  NewChatPage: (props: { error?: string | null }) =>
    React.createElement(
      'div',
      { 'data-testid': 'new-chat-page' },
      props.error ? React.createElement('span', { 'data-testid': 'new-chat-error' }, props.error) : 'new-chat',
    ),
}));

vi.mock('../src/components/ChatsDrawer', () => ({
  ChatsDrawer: () => null,
}));

vi.mock('../src/screens/SetupScreen', () => ({
  SetupScreen: () => React.createElement('div', { 'data-testid': 'setup-screen' }, 'setup'),
}));

import {
  extractTapTarget,
  initNotifications,
  isNativeNotificationServiceActive,
  notificationIntId,
  registerNotificationTapListener,
  showSyncedNotification,
  startBackgroundNotificationService,
  stopBackgroundNotificationService,
  type NotificationTapTarget,
} from '../src/notifications';
import { App } from '../src/App';

const sampleNotification: NotificationItem = {
  id: 'notif-1',
  sessionId: 'sess-1',
  conversationId: 'conv-1',
  agent: 'claude',
  projectName: 'shellgui',
  cwd: '/home/user/projects/shellgui',
  preview: 'Done refactoring notifications.',
  kind: 'turn_complete',
  createdAt: '2026-12-19T11:00:00Z',
  read: false,
};

function resetMocks() {
  vi.clearAllMocks();
  mocks.isNativePlatform.mockReturnValue(false);
  mocks.isPluginAvailable.mockReturnValue(false);
  mocks.localCheckPermissions.mockResolvedValue({ display: 'granted' });
  mocks.localRequestPermissions.mockResolvedValue({ display: 'granted' });
  mocks.localCreateChannel.mockResolvedValue(undefined);
  mocks.localSchedule.mockResolvedValue(undefined);
  mocks.localRemoveDelivered.mockResolvedValue(undefined);
  mocks.localAddListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });

  mocks.nativeStartService.mockResolvedValue({ running: true });
  mocks.nativeStopService.mockResolvedValue(undefined);
  mocks.nativeSetAppState.mockResolvedValue(undefined);
  mocks.nativeConsumePendingTap.mockResolvedValue({ target: null });
  mocks.nativeIsServiceRunning.mockResolvedValue({ running: false });
  mocks.nativeAddListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });

  mocks.appGetState.mockResolvedValue({ isActive: false });
  mocks.appAddListener.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) });
  mocks.appMinimizeApp.mockResolvedValue(undefined);

  mocks.loadConnectionConfig.mockResolvedValue({
    host: '127.0.0.1',
    port: 7331,
    token: 'secret',
  });
  mocks.saveConnectionConfig.mockResolvedValue(undefined);

  mocks.clientMethods.listConversations.mockResolvedValue([
    {
      id: 'conv-1',
      agent: 'claude',
      cwd: '/home/user/projects/shellgui',
      title: 'Notification Routing',
      updatedAt: '2026-12-19T11:00:00Z',
    },
  ]);
  mocks.clientMethods.listProjects.mockResolvedValue([]);
  mocks.clientMethods.health.mockResolvedValue({ ok: true, version: 'test', projectsRoot: '/p' });
  mocks.clientMethods.getQuota.mockResolvedValue(null);
  mocks.clientMethods.getConversation.mockResolvedValue([
    {
      id: 'm1',
      role: 'assistant',
      text: 'All done!',
      createdAt: '2026-12-19T11:00:00Z',
    },
  ]);
  mocks.clientMethods.createSession.mockResolvedValue({
    sessionId: 'sess-resumed',
    agent: 'claude',
    cwd: '/home/user/projects/shellgui',
    resumeFromSeq: 5,
    queuedMessages: [],
  });
  mocks.clientMethods.markNotificationsRead.mockResolvedValue({ ok: true, ids: ['notif-1'] });
  mocks.clientMethods.connectNotifications.mockReturnValue({ close: vi.fn() });
}

describe('notification helpers', () => {
  beforeEach(async () => {
    resetMocks();
    await stopBackgroundNotificationService();
  });

  it('computes deterministic FNV-1a notification IDs matching Android vectors', () => {
    expect(notificationIntId('')).toBe(18652616);
    expect(notificationIntId('test-id')).toBe(1156563014);
    expect(notificationIntId('550e8400-e29b-41d4-a716-446655440000')).toBe(144586027);

    const a = notificationIntId('notif-alpha');
    const b = notificationIntId('notif-alpha');
    const c = notificationIntId('notif-beta');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    for (const id of [a, c, notificationIntId('')]) {
      expect(Number.isInteger(id)).toBe(true);
      expect(id).toBeGreaterThanOrEqual(1);
      expect(id).toBeLessThanOrEqual(2147483646);
    }
  });

  it('deduplicates concurrent initNotifications calls', async () => {
    let resolveCheck!: (value: { display: string }) => void;
    let resolveRequest!: (value: { display: string }) => void;
    mocks.localCheckPermissions.mockReturnValue(
      new Promise<{ display: string }>((resolve) => {
        resolveCheck = resolve;
      }),
    );
    mocks.localRequestPermissions.mockReturnValue(
      new Promise<{ display: string }>((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const p1 = initNotifications();
    const p2 = initNotifications();
    const p3 = initNotifications();

    expect(mocks.localCheckPermissions).toHaveBeenCalledTimes(1);

    resolveCheck({ display: 'prompt' });
    await waitFor(() => {
      expect(mocks.localRequestPermissions).toHaveBeenCalledTimes(1);
    });
    resolveRequest({ display: 'granted' });

    expect(await Promise.all([p1, p2, p3])).toEqual(['granted', 'granted', 'granted']);
    expect(mocks.localCheckPermissions).toHaveBeenCalledTimes(1);
    expect(mocks.localRequestPermissions).toHaveBeenCalledTimes(1);

    // Subsequent call after completion starts a fresh check.
    mocks.localCheckPermissions.mockResolvedValueOnce({ display: 'granted' });
    expect(await initNotifications()).toBe('granted');
    expect(mocks.localCheckPermissions).toHaveBeenCalledTimes(2);
  });

  it('accepts native session tap targets', () => {
    expect(extractTapTarget({ agent: 'native', cwd: '/tmp/proj' })).toEqual({
      agent: 'native',
      cwd: '/tmp/proj',
    });
    expect(extractTapTarget({ agent: 'bogus', cwd: '/tmp/proj' })).toBeNull();
  });

  it('validates and extracts tap targets safely', () => {
    expect(
      extractTapTarget({
        notificationId: 'n1',
        sessionId: 's1',
        conversationId: 'c1',
        agent: 'claude',
        cwd: '/tmp/proj',
        projectName: 'proj',
      }),
    ).toEqual({
      notificationId: 'n1',
      sessionId: 's1',
      conversationId: 'c1',
      agent: 'claude',
      cwd: '/tmp/proj',
      projectName: 'proj',
    });

    expect(extractTapTarget({ agent: 'agy', cwd: '/repo', sessionId: '', projectName: 42 })).toEqual(
      {
        agent: 'agy',
        cwd: '/repo',
      },
    );

    expect(extractTapTarget(null)).toBeNull();
    expect(extractTapTarget('bad')).toBeNull();
    expect(extractTapTarget({ agent: 'unknown', cwd: '/repo' })).toBeNull();
    expect(extractTapTarget({ agent: 'codex', cwd: '/repo' })).toEqual({
      agent: 'codex',
      cwd: '/repo',
    });
    expect(extractTapTarget({ agent: 'claude', cwd: '   ' })).toBeNull();
    expect(extractTapTarget({ agent: 'agy' })).toBeNull();
  });

  it('attaches extra payload on fallback path and skips scheduling when native service is active', async () => {
    await showSyncedNotification(sampleNotification, false);

    expect(mocks.localSchedule).toHaveBeenCalledTimes(1);
    const scheduled = mocks.localSchedule.mock.calls[0][0].notifications[0];
    expect(scheduled.id).toBe(notificationIntId(sampleNotification.id));
    expect(scheduled.extra).toEqual({
      notificationId: 'notif-1',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      agent: 'claude',
      cwd: '/home/user/projects/shellgui',
      projectName: 'shellgui',
    });

    mocks.localSchedule.mockClear();
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);
    mocks.nativeStartService.mockResolvedValue({ running: true });

    const started = await startBackgroundNotificationService({
      host: '127.0.0.1',
      port: 7331,
      token: 'secret',
    });
    expect(started).toBe(true);
    expect(isNativeNotificationServiceActive()).toBe(true);

    await showSyncedNotification(sampleNotification, false);
    expect(mocks.localSchedule).not.toHaveBeenCalled();

    await stopBackgroundNotificationService();
    expect(isNativeNotificationServiceActive()).toBe(false);
    expect(mocks.nativeStopService).toHaveBeenCalledTimes(1);

    await showSyncedNotification(sampleNotification, false);
    expect(mocks.localSchedule).toHaveBeenCalledTimes(1);
  });

  it('listens to both LocalNotifications and native TillrNotifications, deduplicates, and cleans up', async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);

    const pendingTarget: NotificationTapTarget = {
      notificationId: 'notif-cold',
      sessionId: 'sess-cold',
      conversationId: 'conv-cold',
      agent: 'agy',
      cwd: '/home/user/projects/shellgui',
      projectName: 'shellgui',
    };
    const liveTarget: NotificationTapTarget = {
      notificationId: 'notif-live',
      sessionId: 'sess-live',
      agent: 'claude',
      cwd: '/home/user/projects/other',
      projectName: 'other',
    };

    const nativeRemove = vi.fn().mockResolvedValue(undefined);
    const localRemove = vi.fn().mockResolvedValue(undefined);
    let nativeCb: ((t: NotificationTapTarget) => void) | undefined;
    let localCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;

    mocks.nativeAddListener.mockImplementation(
      async (_ev: string, cb: (t: NotificationTapTarget) => void) => {
        nativeCb = cb;
        return { remove: nativeRemove };
      },
    );
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localCb = cb;
        return { remove: localRemove };
      },
    );
    mocks.nativeConsumePendingTap.mockResolvedValue({ target: pendingTarget });

    const onTap = vi.fn();
    const cleanup = registerNotificationTapListener(onTap);

    await waitFor(() => {
      expect(onTap).toHaveBeenCalledWith(pendingTarget);
    });

    // Duplicate delivery from native event for the same pending tap should be deduped.
    nativeCb?.(pendingTarget);
    expect(onTap).toHaveBeenCalledTimes(1);

    // Distinct tap via LocalNotifications should fire.
    localCb?.({ notification: { extra: liveTarget } });
    expect(onTap).toHaveBeenCalledTimes(2);
    expect(onTap).toHaveBeenLastCalledWith(liveTarget);

    // Invalid payload is ignored.
    localCb?.({ notification: { extra: { agent: 'invalid', cwd: '' } } });
    expect(onTap).toHaveBeenCalledTimes(2);

    cleanup();
    expect(nativeRemove).toHaveBeenCalledTimes(1);
    expect(localRemove).toHaveBeenCalledTimes(1);

    // Events after cleanup are ignored.
    nativeCb?.({ agent: 'claude', cwd: '/after', sessionId: 's-after' });
    expect(onTap).toHaveBeenCalledTimes(2);
  });

  it('removes late-resolving listener handles when cleaned up early', async () => {
    const localRemove = vi.fn().mockResolvedValue(undefined);
    let resolveHandle!: (h: { remove: () => Promise<void> }) => void;
    mocks.localAddListener.mockReturnValue(
      new Promise<{ remove: () => Promise<void> }>((resolve) => {
        resolveHandle = resolve;
      }),
    );

    const cleanup = registerNotificationTapListener(vi.fn());
    cleanup();
    resolveHandle({ remove: localRemove });

    await waitFor(() => {
      expect(localRemove).toHaveBeenCalledTimes(1);
    });
  });
});

describe('App notification tap routing', () => {
  beforeEach(async () => {
    resetMocks();
    await stopBackgroundNotificationService();
  });

  it('opens conversation chat on tap, marks read, and does not reload if already viewing it', async () => {
    let localTapCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );

    render(React.createElement(App));

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-page')).toBeInTheDocument();
    }, { timeout: 5000 });
    // The page can render before the chat list loads, and the chat title comes from that list.
    await waitFor(() => expect(mocks.clientMethods.listConversations).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(mocks.clientMethods.listConversations.mock.results.map((r) => r.value));
    });

    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-1',
            sessionId: 'sess-1',
            conversationId: 'conv-1',
            agent: 'claude',
            cwd: '/home/user/projects/shellgui',
            projectName: 'shellgui',
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-screen')).toHaveTextContent(
        'claude:sess-resumed:Notification Routing:/home/user/projects/shellgui:1',
      );
    });

    expect(mocks.clientMethods.getConversation).toHaveBeenCalledWith('claude', 'conv-1');
    expect(mocks.clientMethods.createSession).toHaveBeenCalledWith({
      agent: 'claude',
      cwd: '/home/user/projects/shellgui',
      conversationId: 'conv-1',
    });
    // Marking read happens asynchronously after the chat screen mounts.
    await waitFor(() => {
      expect(mocks.clientMethods.markNotificationsRead).toHaveBeenCalledWith({
        ids: ['notif-1'],
        conversationId: 'conv-1',
        sessionId: 'sess-resumed',
      });
    }, { timeout: 5000 });

    mocks.clientMethods.getConversation.mockClear();
    mocks.clientMethods.createSession.mockClear();
    mocks.clientMethods.markNotificationsRead.mockClear();

    // Tapping again while already viewing the same conversation should NOT reload.
    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-2',
            sessionId: 'sess-resumed',
            conversationId: 'conv-1',
            agent: 'claude',
            cwd: '/home/user/projects/shellgui',
            projectName: 'shellgui',
          },
        },
      });
    });

    await waitFor(() => {
      expect(mocks.clientMethods.markNotificationsRead).toHaveBeenCalledWith({
        ids: ['notif-2'],
        conversationId: 'conv-1',
        sessionId: 'sess-resumed',
      });
    }, { timeout: 5000 });
    expect(mocks.clientMethods.getConversation).not.toHaveBeenCalled();
    expect(mocks.clientMethods.createSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'uses the real title and project folder',
      conversation: { id: 'conv-1', title: 'Notification Routing' },
      title: 'Notification Routing',
      projectCwd: '/home/user/projects/main',
    },
    {
      name: 'keeps the folder name when the chat has no title',
      conversation: { id: 'conv-1', title: '' },
      title: 'shellgui',
      projectCwd: '/home/user/projects/main',
    },
    {
      name: 'keeps the folder name when the chat is not in the list',
      conversation: { id: 'conv-other', title: 'Another chat' },
      title: 'shellgui',
      projectCwd: null,
    },
  ])('$name when the chat list arrives after the chat opens', async (scenario) => {
    let resolveList: (list: unknown[]) => void = () => {};
    const pendingList = new Promise<unknown[]>((resolve) => {
      resolveList = resolve;
    });
    mocks.clientMethods.listConversations.mockReturnValue(pendingList);
    let localTapCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );

    render(React.createElement(App));
    await waitFor(() => {
      expect(screen.getByTestId('new-chat-page')).toBeInTheDocument();
    }, { timeout: 5000 });

    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-1',
            conversationId: 'conv-1',
            agent: 'claude',
            cwd: '/home/user/projects/shellgui',
            projectName: 'shellgui',
          },
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('chat-screen')).toHaveTextContent('claude:sess-resumed:shellgui:');
    }, { timeout: 5000 });

    await act(async () => {
      resolveList([
        {
          agent: 'claude',
          cwd: '/home/user/projects/shellgui',
          projectCwd: '/home/user/projects/main',
          updatedAt: '2026-12-19T11:00:00Z',
          ...scenario.conversation,
        },
      ]);
      await pendingList;
    });

    await waitFor(() => {
      const chat = screen.getByTestId('chat-screen');
      expect(chat).toHaveTextContent(`claude:sess-resumed:${scenario.title}:`);
      expect(chat.getAttribute('data-project-cwd')).toBe(scenario.projectCwd);
    });
    expect(mocks.clientMethods.createSession).toHaveBeenCalledTimes(1);
  });

  it('opens a live session directly when tap target has only sessionId', async () => {
    let localTapCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );

    render(React.createElement(App));

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-page')).toBeInTheDocument();
    });

    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-live',
            sessionId: 'sess-only',
            agent: 'agy',
            cwd: '/home/user/projects/demo',
            projectName: 'demo',
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-screen')).toHaveTextContent(
        'agy:sess-only:demo:/home/user/projects/demo:0',
      );
    });

    expect(mocks.clientMethods.getConversation).not.toHaveBeenCalled();
    expect(mocks.clientMethods.createSession).not.toHaveBeenCalled();
    expect(mocks.clientMethods.markNotificationsRead).toHaveBeenCalledWith({
      ids: ['notif-live'],
      sessionId: 'sess-only',
    });
  });

  it('starts background notification service on connect and syncs setAppState when opening a chat', async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);

    let nativeTapCb: ((t: NotificationTapTarget) => void) | undefined;
    mocks.nativeAddListener.mockImplementation(
      async (_ev: string, cb: (t: NotificationTapTarget) => void) => {
        nativeTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );

    render(React.createElement(App));

    await waitFor(() => {
      expect(mocks.nativeStartService).toHaveBeenCalledWith({
        host: '127.0.0.1',
        port: 7331,
        token: 'secret',
      });
    });

    await act(async () => {
      nativeTapCb?.({
        notificationId: 'notif-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        agent: 'claude',
        cwd: '/home/user/projects/shellgui',
        projectName: 'shellgui',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-screen')).toBeInTheDocument();
    });

    await waitFor(() => {
      expect(mocks.nativeSetAppState).toHaveBeenCalledWith(
        expect.objectContaining({
          activeSessionId: 'sess-resumed',
          activeConversationId: 'conv-1',
        }),
      );
    });
  });

  it('propagates getConversation error instead of opening an empty chat', async () => {
    let localTapCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );
    mocks.clientMethods.getConversation.mockRejectedValueOnce(new Error('History load failed'));

    render(React.createElement(App));

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-page')).toBeInTheDocument();
    });

    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-err',
            sessionId: 'sess-err',
            conversationId: 'conv-err',
            agent: 'claude',
            cwd: '/home/user/projects/shellgui',
            projectName: 'shellgui',
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-error')).toHaveTextContent('History load failed');
    });
    expect(screen.queryByTestId('chat-screen')).not.toBeInTheDocument();
    expect(mocks.clientMethods.markNotificationsRead).not.toHaveBeenCalled();
  });

  it('ignores stale overlapping notification taps', async () => {
    let localTapCb: ((e: { notification?: { extra?: unknown } }) => void) | undefined;
    mocks.localAddListener.mockImplementation(
      async (_ev: string, cb: (e: { notification?: { extra?: unknown } }) => void) => {
        localTapCb = cb;
        return { remove: vi.fn().mockResolvedValue(undefined) };
      },
    );

    let resolveFirstHistory!: (msgs: Array<{ id: string; role: string; text: string; createdAt: string }>) => void;
    let resolveFirstSession!: (s: { sessionId: string; agent: string; cwd: string; resumeFromSeq: number }) => void;

    mocks.clientMethods.getConversation
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstHistory = resolve;
          }),
      )
      .mockResolvedValueOnce([
        { id: 'm2', role: 'assistant', text: 'Second chat', createdAt: '2026-12-19T11:01:00Z' },
      ]);

    mocks.clientMethods.createSession
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstSession = resolve;
          }),
      )
      .mockResolvedValueOnce({
        sessionId: 'sess-second',
        agent: 'agy',
        cwd: '/home/user/projects/second',
        resumeFromSeq: 2,
        queuedMessages: [],
      });

    render(React.createElement(App));

    await waitFor(() => {
      expect(screen.getByTestId('new-chat-page')).toBeInTheDocument();
    });

    // Fire tap 1 (slow)
    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-first',
            conversationId: 'conv-first',
            agent: 'claude',
            cwd: '/home/user/projects/first',
            projectName: 'first',
          },
        },
      });
    });

    // Fire tap 2 (fast) before tap 1 resolves
    await act(async () => {
      localTapCb?.({
        notification: {
          extra: {
            notificationId: 'notif-second',
            conversationId: 'conv-second',
            agent: 'agy',
            cwd: '/home/user/projects/second',
            projectName: 'second',
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-screen')).toHaveTextContent(
        'agy:sess-second:second:/home/user/projects/second:1',
      );
    });

    // Now let tap 1 finish; it must be ignored and must not overwrite tap 2 or mark read.
    await act(async () => {
      resolveFirstHistory([
        { id: 'm1', role: 'assistant', text: 'First chat', createdAt: '2026-12-19T11:00:00Z' },
      ]);
      resolveFirstSession({
        sessionId: 'sess-first',
        agent: 'claude',
        cwd: '/home/user/projects/first',
        resumeFromSeq: 1,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('chat-screen')).toHaveTextContent(
      'agy:sess-second:second:/home/user/projects/second:1',
    );
    expect(mocks.clientMethods.markNotificationsRead).toHaveBeenCalledTimes(1);
    expect(mocks.clientMethods.markNotificationsRead).toHaveBeenCalledWith({
      ids: ['notif-second'],
      conversationId: 'conv-second',
      sessionId: 'sess-second',
    });
  });

  it('extracts schedule notification tap targets and formats schedule_* notifications', async () => {
    const {
      extractTapTarget,
      formatNotificationBody,
      formatNotificationTitle,
      showSyncedNotification,
    } = await import('../src/notifications');

    mocks.isNativePlatform.mockReturnValue(false);
    mocks.appGetState.mockResolvedValue({ isActive: false });
    mocks.localCheckPermissions.mockResolvedValue({ display: 'granted' });
    mocks.localCreateChannel.mockResolvedValue(undefined);
    mocks.localSchedule.mockResolvedValue(undefined);

    expect(
      extractTapTarget({
        notificationId: 'n-sched',
        scheduleId: 'job-42',
        kind: 'schedule_completed',
        sessionId: 'sess-42',
        agent: 'claude',
        cwd: '/home/user/proj',
      }),
    ).toEqual({
      notificationId: 'n-sched',
      scheduleId: 'job-42',
      kind: 'schedule_completed',
      sessionId: 'sess-42',
      agent: 'claude',
      cwd: '/home/user/proj',
    });

    // Schedule tap targets without cwd/agent remain valid so UI can open Schedules view
    expect(
      extractTapTarget({
        scheduleId: 'job-shell',
        kind: 'schedule_failed',
      }),
    ).toEqual({
      scheduleId: 'job-shell',
      kind: 'schedule_failed',
      agent: 'native',
      cwd: '',
    });

    const started: NotificationItem = {
      id: 'ns-1',
      sessionId: '',
      scheduleId: 'job-1',
      agent: 'native',
      projectName: 'shellgui',
      cwd: '/home/u/shellgui',
      preview: '',
      kind: 'schedule_started',
      createdAt: '2026-12-27T10:00:00Z',
      read: false,
    };
    const completed: NotificationItem = { ...started, id: 'ns-2', kind: 'schedule_completed' };
    const failed: NotificationItem = { ...started, id: 'ns-3', kind: 'schedule_failed' };

    expect(formatNotificationTitle(started)).toBe('Schedule · shellgui (Schedule started)');
    expect(formatNotificationBody(started)).toBe('Scheduled job started.');
    expect(formatNotificationTitle(completed)).toBe('Schedule · shellgui (Schedule completed)');
    expect(formatNotificationBody(completed)).toBe('Scheduled job completed.');
    expect(formatNotificationTitle(failed)).toBe('Schedule · shellgui (Schedule failed)');
    expect(formatNotificationBody(failed)).toBe('Scheduled job failed.');

    await showSyncedNotification(completed, false);
    expect(mocks.localSchedule).toHaveBeenCalledWith({
      notifications: [
        expect.objectContaining({
          title: 'Schedule · shellgui (Schedule completed)',
          body: 'Scheduled job completed.',
          extra: expect.objectContaining({
            scheduleId: 'job-1',
            kind: 'schedule_completed',
          }),
        }),
      ],
    });
  });

  it('closes SchedulesScreen when tapping a conversationId notification', async () => {
    const { App } = await import('../src/App');
    let onTap: ((target: unknown) => void) | null = null;

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);
    mocks.nativeAddListener.mockImplementation(async (_name: string, fn: (t: unknown) => void) => {
      onTap = fn;
      return { remove: vi.fn(async () => {}) };
    });
    mocks.nativeConsumePendingTap.mockResolvedValue({ target: null });
    mocks.nativeStartService.mockResolvedValue({ running: true });
    mocks.nativeSetAppState.mockResolvedValue(undefined);
    mocks.localAddListener.mockResolvedValue({ remove: vi.fn(async () => {}) });
    mocks.localCheckPermissions.mockResolvedValue({ display: 'granted' });
    mocks.localCreateChannel.mockResolvedValue(undefined);
    mocks.appAddListener.mockResolvedValue({ remove: vi.fn(async () => {}) });
    mocks.loadConnectionConfig.mockResolvedValue({
      host: '100.64.0.1',
      port: 3000,
      token: 'tok',
    });
    mocks.clientMethods.listConversations.mockResolvedValue([
      {
        id: 'conv-42',
        agent: 'claude',
        title: 'Target Chat',
        cwd: '/home/u/proj',
        updatedAt: '2026-12-27T10:00:00Z',
        running: false,
      },
    ]);
    mocks.clientMethods.listProjects.mockResolvedValue([{ name: 'proj', path: '/home/u/proj' }]);
    mocks.clientMethods.health.mockResolvedValue({ ok: true, generalDir: '/home/u/proj' });
    mocks.clientMethods.getQuota.mockResolvedValue({});
    mocks.clientMethods.connectNotifications.mockReturnValue({ close: vi.fn() });
    mocks.clientMethods.getConversation.mockResolvedValue([]);
    mocks.clientMethods.createSession.mockResolvedValue({
      sessionId: 'sess-42',
      agent: 'claude',
      cwd: '/home/u/proj',
      resumeFromSeq: 0,
    });
    mocks.clientMethods.markNotificationsRead.mockResolvedValue({ ok: true, ids: [] });

    render(React.createElement(App));
    await waitFor(() => expect(onTap).not.toBeNull());

    // First open SchedulesScreen via a schedule notification without sessionId/conversationId
    await act(async () => {
      onTap?.({
        notificationId: 'n-open-sched',
        scheduleId: 'job-99',
        kind: 'schedule_failed',
        agent: 'native',
        cwd: '',
      });
    });
    expect(await screen.findByRole('heading', { name: 'Schedules' })).toBeInTheDocument();

    // An approval question of a schedule opens the schedules, not a chat
    mocks.clientMethods.getConversation.mockClear();
    await act(async () => {
      onTap?.({
        notificationId: 'n-approval',
        scheduleId: 'job-99',
        sessionId: '',
        conversationId: 'conv-42',
        kind: 'question',
        agent: 'claude',
        cwd: '/home/u/proj',
      });
    });
    expect(screen.getByRole('heading', { name: 'Schedules' })).toBeInTheDocument();
    expect(mocks.clientMethods.getConversation).not.toHaveBeenCalled();

    // Now tap a conversationId notification — SchedulesScreen must close and ChatScreen must open
    await act(async () => {
      onTap?.({
        notificationId: 'n-conv-42',
        conversationId: 'conv-42',
        agent: 'claude',
        cwd: '/home/u/proj',
        projectName: 'proj',
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Schedules' })).not.toBeInTheDocument();
      expect(screen.getByTestId('chat-screen')).toHaveTextContent('Target Chat');
    });
  });
});

describe('native service host policy', () => {
  beforeEach(() => {
    resetMocks();
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);
  });

  it.each([
    { host: 'h.example.com', port: 443, token: 't', scheme: 'https' as const },
    { host: '100.64.0.1', port: 443, token: 't', scheme: 'https' as const },
    { host: '192.168.1.2', port: 7890, token: 't', allowInsecure: true },
  ])('is started with scheme and consent for $host', async (config) => {
    await expect(startBackgroundNotificationService(config)).resolves.toBe(true);
    expect(mocks.nativeStartService).toHaveBeenCalledWith(config);
  });

  it.each([
    { host: '192.168.1.2', port: 7890, token: 't' },
    { host: '192.168.1.2', port: 7890, token: 't', allowInsecure: false },
    { host: 'h.example.com', port: 80, token: 't', allowInsecure: true },
    { host: 'h.example.com/x', port: 443, token: 't', scheme: 'https' as const },
  ])('is stopped, never started, for $host', async (config) => {
    await expect(startBackgroundNotificationService(config)).resolves.toBe(false);
    expect(mocks.nativeStartService).not.toHaveBeenCalled();
    expect(mocks.nativeStopService).toHaveBeenCalled();
  });

  it('ends stopped when stop arrives while the native start is in flight', async () => {
    let resolveStart: (value: { running: boolean }) => void = () => {};
    mocks.nativeStartService.mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const starting = startBackgroundNotificationService({ host: '100.64.0.1', port: 7890, token: 't' });
    await waitFor(() => expect(mocks.nativeStartService).toHaveBeenCalled());
    await stopBackgroundNotificationService();
    resolveStart({ running: true });
    await expect(starting).resolves.toBe(false);
    expect(isNativeNotificationServiceActive()).toBe(false);
    expect(mocks.nativeStopService).toHaveBeenCalled();
  });

  it('does not let a slow start undo a later stop', async () => {
    const starting = startBackgroundNotificationService({ host: '100.64.0.1', port: 7890, token: 't' });
    await stopBackgroundNotificationService();
    await expect(starting).resolves.toBe(false);
    expect(mocks.nativeStartService).not.toHaveBeenCalled();
  });
});
