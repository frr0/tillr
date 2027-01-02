import { useCallback, useEffect, useRef, useState } from 'react';
import { projectNameOf } from './projectName';
import { App as CapacitorApp } from '@capacitor/app';
import type {
  AgentType,
  ChatMessage,
  ConversationSummary,
  CreateSessionRequest,
  EffortLevel,
  ImageAttachment,
  NativeBillingMode,
  NotificationItem,
  ProjectInfo,
  QueuedMessage,
  ScheduleJob,
  SideAgentInfo,
  SubagentInfo,
  TurnInterruption,
  QuotaResponse,
  SessionSupervisorSettings,
} from '@tillr/shared';
import { TillrClient, type ConnectionConfig } from './api/client';
import { loadConnectionConfig, saveConnectionConfig } from './store/connectionStore';
import { SetupScreen, type SettingsSection } from './screens/SetupScreen';
import { NewChatPage } from './screens/NewChatPage';
import { SchedulesScreen } from './screens/SchedulesScreen';
import { ChatScreen, type HandoffCompletedInfo } from './screens/ChatScreen';
import { reopenConversation } from './reopenChat';
import type { ComposerDraft } from './components/Composer';
import { ChatsDrawer } from './components/ChatsDrawer';
import { ScheduleFormSheet, type ScheduleFormInitial } from './components/ScheduleFormSheet';
import { useSchedules } from './hooks/useSchedules';
import { buildQuickScheduleTrigger, describeActionFailure, type ActionFeedback } from './schedules/scheduleFormat';
import { dismissTopLayer } from './components/schedules/layers';
import {
  dismissSyncedNotifications,
  initNotifications,
  isAppInForeground,
  isScheduleNotificationKind,
  notificationKindLabel,
  isExternalApprovalNotification,
  registerNotificationTapListener,
  showSyncedNotification,
  startBackgroundNotificationService,
  syncNotificationAppState,
  type NotificationTapTarget,
} from './notifications';

interface ActiveChat {
  sessionId: string;
  conversationId?: string;
  agent: AgentType;
  cwd: string;
  title: string;
  initialMessages: ChatMessage[];
  initialSinceSeq: number;
  initialQueuedMessages?: QueuedMessage[];
  initialSubagents?: SubagentInfo[];
  initialSideAgents?: SideAgentInfo[];
  initialInterrupted?: TurnInterruption;
  /** Unsent composer draft carried over when the same chat is reopened after a daemon restart. */
  initialDraft?: ComposerDraft;
  model?: string;
  chrome?: boolean;
  effort?: EffortLevel;
  effortPending?: boolean;
  disableSkills?: boolean;
  safeMode?: boolean;
  billingMode?: NativeBillingMode;
  enabledMcps?: string[];
  supervisor?: SessionSupervisorSettings;
  worktreeBranch?: string;
  projectCwd?: string;
  /** The title is a placeholder: replace it once the chat list provides the real one. */
  titleIsFallback?: boolean;
  /** First message to send automatically (handoff or first prompt from NewChatPage). */
  initialPrompt?: string;
  initialImages?: ImageAttachment[];
  /** One-off notice shown in the chat (e.g. where a handoff note was saved). */
  initialNotice?: string;
}

export function App() {
  const [config, setConfig] = useState<ConnectionConfig | null>(null);
  const [client, setClient] = useState<TillrClient | null>(null);
  const [showSetup, setShowSetup] = useState(true);
  const [setupSection, setSetupSection] = useState<SettingsSection | null>(null);
  const openSettings = useCallback((section?: SettingsSection) => {
    setSetupSection(section ?? null);
    setShowSetup(true);
  }, []);
  const closeSettings = useCallback(() => {
    setSetupSection(null);
    setShowSetup(false);
  }, []);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [generalDir, setGeneralDir] = useState<string | undefined>();
  const [quota, setQuota] = useState<QuotaResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scheduleFeedback, setScheduleFeedback] = useState<ActionFeedback | null>(null);
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const [showDrawer, setShowDrawer] = useState(false);
  const [showSchedules, setShowSchedules] = useState(false);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | null>(null);
  const [showQuickScheduleForm, setShowQuickScheduleForm] = useState(false);
  const [quickScheduleInitial, setQuickScheduleInitial] = useState<ScheduleFormInitial | null>(null);
  const [scheduleToast, setScheduleToast] = useState<NotificationItem | null>(null);
  const [unreadNotifications, setUnreadNotifications] = useState<NotificationItem[]>([]);
  const [pendingTapTarget, setPendingTapTarget] = useState<NotificationTapTarget | null>(null);

  const schedules = useSchedules(client && !showSetup ? client : null);

  const inForegroundRef = useRef(typeof document !== 'undefined' ? !document.hidden : true);
  const tapRequestSeqRef = useRef(0);
  const schedulesBackHandlerRef = useRef<(() => boolean) | null>(null);
  const handleSchedulesBackHandlerChange = useCallback((handler: (() => boolean) | null) => {
    schedulesBackHandlerRef.current = handler;
  }, []);
  const settingsBackHandlerRef = useRef<(() => boolean) | null>(null);
  const handleSettingsBackHandlerChange = useCallback((handler: (() => boolean) | null) => {
    settingsBackHandlerRef.current = handler;
  }, []);
  const handleInitialSelectedScheduleConsumed = useCallback(() => {
    setSelectedScheduleId(null);
  }, []);
  const stateRef = useRef({
    activeChat,
    showSetup,
    showDrawer,
    showSchedules,
    showQuickScheduleForm,
    client,
    conversations,
  });
  stateRef.current = {
    activeChat,
    showSetup,
    showDrawer,
    showSchedules,
    showQuickScheduleForm,
    client,
    conversations,
  };

  useEffect(() => {
    initNotifications();
    loadConnectionConfig().then((saved) => {
      if (saved) {
        setConfig(saved);
        try {
          setClient(new TillrClient(saved));
          closeSettings();
        } catch {
          openSettings();
        }
      }
    });
  }, []);

  const refreshQuota = useCallback(async (c: TillrClient, force = false) => {
    try {
      setQuota(await c.getQuota(force));
    } catch {
      // Keep previous quota if fetch fails.
    }
  }, []);

  const refreshData = useCallback(
    async (c: TillrClient, forceQuota = false) => {
      setLoading(true);
      try {
        const [convs, projs, health] = await Promise.all([
          c.listConversations(),
          c.listProjects(),
          c.health().catch(() => null),
        ]);
        setConversations(convs);
        setProjects(projs);
        if (health) setGeneralDir(health.generalDir);
      } catch {
        // Keep previous list if offline temporarily.
      } finally {
        setLoading(false);
      }
      refreshQuota(c, forceQuota);
    },
    [refreshQuota],
  );

  useEffect(() => {
    let handle: { remove: () => Promise<void> } | null = null;
    CapacitorApp.addListener('backButton', () => {
      const {
        activeChat: chat,
        showSetup: setup,
        showDrawer: drawer,
        showSchedules: schedulesOpen,
        showQuickScheduleForm: quickFormOpen,
        client: c,
      } = stateRef.current;
      if (quickFormOpen) {
        // A form sub-page goes back to its root before the form closes.
        if (!dismissTopLayer()) setShowQuickScheduleForm(false);
        return;
      }
      if (drawer) {
        setShowDrawer(false);
        return;
      }
      // A settings sub-view (the extensions catalog) closes before Settings itself.
      if (settingsBackHandlerRef.current?.()) {
        return;
      }
      if (setup && c) {
        closeSettings();
        return;
      }
      if (schedulesOpen) {
        if (schedulesBackHandlerRef.current?.()) {
          return;
        }
        setShowSchedules(false);
        return;
      }
      if (chat) {
        setActiveChat(null);
        if (c) refreshData(c);
        return;
      }
      CapacitorApp.minimizeApp().catch(() => {});
    })
      .then((h) => {
        handle = h;
      })
      .catch(() => {});

    return () => {
      handle?.remove().catch(() => {});
    };
  }, [refreshData]);

  useEffect(() => {
    if (config && client && !showSetup) {
      void startBackgroundNotificationService(config);
    }
  }, [config, client, showSetup]);

  useEffect(() => {
    void syncNotificationAppState({
      inForeground: inForegroundRef.current,
      activeSessionId: activeChat?.sessionId ?? null,
      activeConversationId: activeChat?.conversationId ?? null,
    });
  }, [activeChat?.sessionId, activeChat?.conversationId]);

  useEffect(() => {
    let cancelled = false;
    let handle: { remove: () => Promise<void> } | null = null;
    CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      inForegroundRef.current = isActive;
      const { activeChat: chat, client: c, showSetup: setup } = stateRef.current;
      void syncNotificationAppState({
        inForeground: isActive,
        activeSessionId: chat?.sessionId ?? null,
        activeConversationId: chat?.conversationId ?? null,
      });
      if (isActive && c && !setup) {
        refreshData(c);
      }
    })
      .then((h) => {
        if (cancelled) {
          h.remove().catch(() => {});
        } else {
          handle = h;
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      handle?.remove().catch(() => {});
    };
  }, [refreshData]);

  useEffect(() => {
    return registerNotificationTapListener((target) => {
      setPendingTapTarget(target);
    });
  }, []);

  const openChatFromNotification = useCallback(
    async (c: TillrClient, target: NotificationTapTarget) => {
      const seq = ++tapRequestSeqRef.current;
      setShowDrawer(false);
      closeSettings();

      if (
        isExternalApprovalNotification(target) ||
        (isScheduleNotificationKind(target.kind) && !target.sessionId && !target.conversationId)
      ) {
        setActiveChat(null);
        setShowSchedules(true);
        if (target.scheduleId) setSelectedScheduleId(target.scheduleId);
        if (target.notificationId) {
          c.markNotificationsRead({ ids: [target.notificationId] }).catch(() => {});
        }
        return;
      }

      const currentChat = stateRef.current.activeChat;
      const viewingSameChat = Boolean(
        currentChat &&
          ((target.sessionId && currentChat.sessionId === target.sessionId) ||
            (target.conversationId && currentChat.conversationId === target.conversationId)),
      );
      if (viewingSameChat) {
        c.markNotificationsRead({
          ids: target.notificationId ? [target.notificationId] : undefined,
          conversationId: target.conversationId ?? currentChat?.conversationId,
          sessionId: target.sessionId ?? currentChat?.sessionId,
        }).catch(() => {});
        return;
      }

      const fallbackTitle =
        target.projectName || target.cwd.split('/').filter(Boolean).pop() || target.agent;

      if (target.conversationId) {
        const convId = target.conversationId;
        setError(null);
        setShowSchedules(false);
        try {
          const [history, session] = await Promise.all([
            c.getConversation(target.agent, convId),
            c.createSession({
              agent: target.agent,
              cwd: target.cwd,
              conversationId: convId,
            }),
          ]);
          if (seq !== tapRequestSeqRef.current) return;
          const matched = stateRef.current.conversations.find(
            (conv) => conv.agent === target.agent && conv.id === convId,
          );
          setActiveChat({
            sessionId: session.sessionId,
            conversationId: convId,
            agent: target.agent,
            cwd: session.cwd,
            title: matched?.title || fallbackTitle,
            titleIsFallback: !matched?.title,
            initialMessages: history,
            initialSinceSeq: session.resumeFromSeq ?? 0,
            initialQueuedMessages: session.queuedMessages,
            initialSubagents: session.subagents,
            initialSideAgents: session.sideAgents,
            initialInterrupted: session.interrupted,
            model: session.model,
            chrome: session.chrome,
            effort: session.effort,
            effortPending: session.effortPending,
            disableSkills: session.disableSkills,
            safeMode: session.safeMode,
            billingMode: session.billingMode,
            enabledMcps: session.enabledMcps,
            supervisor: session.supervisor,
            worktreeBranch: session.worktreeBranch,
            projectCwd: session.projectCwd ?? matched?.projectCwd,
          });
          c.markNotificationsRead({
            ids: target.notificationId ? [target.notificationId] : undefined,
            conversationId: convId,
            sessionId: session.sessionId,
          }).catch(() => {});
        } catch (err) {
          if (seq !== tapRequestSeqRef.current) return;
          setError((err as Error).message || 'Failed to open conversation');
        }
        return;
      }

      if (target.sessionId) {
        const sessionId = target.sessionId;
        setError(null);
        setShowSchedules(false);
        setActiveChat({
          sessionId,
          agent: target.agent,
          cwd: target.cwd,
          title: fallbackTitle,
          initialMessages: [],
          initialSinceSeq: 0,
        });
        c.markNotificationsRead({
          ids: target.notificationId ? [target.notificationId] : undefined,
          sessionId,
        }).catch(() => {});
      }
    },
    [],
  );

  // A chat opened from a notification can load before the chat list: fill in what was missing.
  useEffect(() => {
    if (!activeChat?.conversationId) return;
    const matched = conversations.find(
      (conv) => conv.agent === activeChat.agent && conv.id === activeChat.conversationId,
    );
    if (!matched) return;
    const title = activeChat.titleIsFallback && matched.title ? matched.title : undefined;
    const projectCwd = activeChat.projectCwd ? undefined : matched.projectCwd;
    if (!title && !projectCwd) return;
    setActiveChat((cur) =>
      cur === activeChat
        ? {
            ...cur,
            ...(title ? { title, titleIsFallback: false } : {}),
            ...(projectCwd ? { projectCwd } : {}),
          }
        : cur,
    );
  }, [activeChat, conversations]);

  useEffect(() => {
    if (!client || !pendingTapTarget) return;
    const target = pendingTapTarget;
    setPendingTapTarget(null);
    void openChatFromNotification(client, target);
  }, [client, pendingTapTarget, openChatFromNotification]);

  useEffect(() => {
    if (client && !showSetup) {
      refreshData(client);
    }
  }, [client, showSetup, refreshData]);

  useEffect(() => {
    if (!client || showSetup) return;
    const conn = client.connectNotifications((ev) => {
      if (ev.type === 'snapshot') {
        setUnreadNotifications(ev.notifications.filter((n) => !n.read));
        return;
      }
      if (ev.type === 'read') {
        const readSet = new Set(ev.ids);
        setUnreadNotifications((prev) => prev.filter((n) => !readSet.has(n.id)));
        void dismissSyncedNotifications(ev.ids);
        return;
      }
      if (ev.type === 'created') {
        const item = ev.notification;
        const chat = stateRef.current.activeChat;
        const viewingSameChat = Boolean(
          chat &&
            (chat.sessionId === item.sessionId ||
              (item.conversationId && chat.conversationId === item.conversationId)),
        );
        void (async () => {
          const inForeground = await isAppInForeground();
          if (inForeground && viewingSameChat) {
            client.markNotificationsRead({ ids: [item.id] }).catch(() => {});
          } else {
            setUnreadNotifications((prev) => [item, ...prev.filter((n) => n.id !== item.id)]);
            if (
              inForeground &&
              (isScheduleNotificationKind(item.kind) || isExternalApprovalNotification(item))
            ) {
              setScheduleToast(item);
            }
            await showSyncedNotification(item, viewingSameChat);
          }
          if (!stateRef.current.activeChat) {
            refreshData(client);
          }
        })();
      }
    });
    return () => conn.close();
  }, [client, showSetup, refreshData]);

  const handleConnected = async (nextConfig: ConnectionConfig) => {
    await saveConnectionConfig(nextConfig);
    const nextClient = new TillrClient(nextConfig);
    setConfig(nextConfig);
    setClient(nextClient);
    closeSettings();
  };

  const handleCreateProject = async (name: string): Promise<ProjectInfo> => {
    if (!client) throw new Error('Not connected');
    const created = await client.createProject(name);
    setProjects((prev) =>
      [...prev.filter((p) => p.path !== created.path), created].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    );
    return created;
  };

  const handleTogglePin = async (path: string, pinned: boolean) => {
    if (!client) throw new Error('Not connected');
    setProjects(await client.setProjectPinned(path, pinned));
  };

  const handleCreateSession = async (
    req: CreateSessionRequest,
    initialPrompt?: string,
    initialImages?: ImageAttachment[],
  ) => {
    if (!client) return;
    setError(null);
    setCreatingSession(true);
    try {
      const created = await client.createSession(req);
      const trimmedPrompt = initialPrompt?.trim();
      setActiveChat({
        sessionId: created.sessionId,
        agent: created.agent,
        cwd: created.cwd,
        title: trimmedPrompt ? trimmedPrompt.slice(0, 60) : `New ${created.agent} chat`,
        initialMessages: [],
        initialSinceSeq: created.resumeFromSeq ?? 0,
        model: created.model,
        chrome: created.chrome,
        effort: created.effort,
        effortPending: created.effortPending,
        disableSkills: created.disableSkills,
        safeMode: created.safeMode,
        billingMode: created.billingMode,
        enabledMcps: created.enabledMcps,
        supervisor: created.supervisor,
        worktreeBranch: created.worktreeBranch,
        projectCwd: created.projectCwd,
        initialPrompt: trimmedPrompt || undefined,
        initialImages,
      });
    } catch (err) {
      setError((err as Error).message || 'Failed to start session');
    } finally {
      setCreatingSession(false);
    }
  };

  /** Starts an empty chat with the active chat's agent and folder. */
  const handleNewChatHere = async () => {
    if (!client || !activeChat) return;
    const from = activeChat;
    // Errors propagate to ChatScreen, which shows them in the chat's error banner.
    const created = await client.createSession({
      agent: from.agent,
      cwd: from.cwd,
      ...(from.agent === 'native' && from.billingMode ? { billingMode: from.billingMode } : {}),
    });
    const next: ActiveChat = {
      sessionId: created.sessionId,
      agent: created.agent,
      cwd: created.cwd,
      title: `New ${created.agent} chat`,
      initialMessages: [],
      initialSinceSeq: created.resumeFromSeq ?? 0,
      model: created.model,
      chrome: created.chrome,
      effort: created.effort,
      effortPending: created.effortPending,
      disableSkills: created.disableSkills,
      safeMode: created.safeMode,
      billingMode: created.billingMode,
      enabledMcps: created.enabledMcps,
      supervisor: created.supervisor,
      worktreeBranch: created.worktreeBranch,
      projectCwd: created.projectCwd,
    };
    // Ignore the result if the user moved to another chat meanwhile.
    setActiveChat((cur) => (cur?.sessionId === from.sessionId ? next : cur));
  };

  /** Continues the active chat with the other agent in a new session (other subscription). */
  const handleHandoff = async (
    target: AgentType,
    prompt: string,
    model?: string,
    billingMode?: NativeBillingMode,
  ) => {
    if (!client || !activeChat) return;
    const from = activeChat.agent;
    // Errors propagate to ChatScreen, which shows them in the chat's error banner.
    const created = await client.createSession({
      agent: target,
      cwd: activeChat.cwd,
      // Lets the daemon carry the source session's approval restrictions over.
      handoffFromSessionId: activeChat.sessionId,
      ...(model ? { model } : {}),
      ...(target === 'native' && billingMode ? { billingMode } : {}),
    });
    setActiveChat({
        sessionId: created.sessionId,
        agent: created.agent,
        cwd: created.cwd,
        title: `Continued from ${from}`,
        initialMessages: [],
        initialSinceSeq: created.resumeFromSeq ?? 0,
        model: created.model,
        chrome: created.chrome,
        effort: created.effort,
        effortPending: created.effortPending,
        disableSkills: created.disableSkills,
        safeMode: created.safeMode,
        billingMode: created.billingMode,
        enabledMcps: created.enabledMcps,
        supervisor: created.supervisor,
        worktreeBranch: created.worktreeBranch,
        projectCwd: created.projectCwd,
      initialPrompt: prompt,
    });
  };

  /** The daemon already created the handoff session and sent the note: just open it. */
  const handleHandoffCompleted = (info: HandoffCompletedInfo) => {
    const from = stateRef.current.activeChat;
    if (!from) return;
    setActiveChat({
      sessionId: info.newSessionId,
      agent: info.agent,
      cwd: from.projectCwd ?? from.cwd,
      title: `Handoff from ${from.agent}`,
      initialMessages: [],
      // Replay the whole stream: it carries the handoff note the daemon sent.
      initialSinceSeq: 0,
      ...(info.model ? { model: info.model } : {}),
      ...(info.agent === 'native' && info.billingMode ? { billingMode: info.billingMode } : {}),
      initialNotice: `Handoff note saved to ${info.notePath}`,
    });
  };

  /** The daemon forgot this chat's session (restart): open the conversation again and swap it in. */
  const handleSessionLost = async (
    conversationId?: string,
    getDraft?: () => ComposerDraft,
  ): Promise<boolean> => {
    const chat = stateRef.current.activeChat;
    const c = stateRef.current.client;
    const convId = conversationId ?? chat?.conversationId;
    if (!chat || !c || !convId) return false;
    const lostSessionId = chat.sessionId;
    const reopened = await reopenConversation(
      c,
      { agent: chat.agent, cwd: chat.cwd, conversationId: convId },
      { isCancelled: () => stateRef.current.activeChat?.sessionId !== lostSessionId },
    );
    // The user left the chat meanwhile: nothing to show, and no banner either.
    if (stateRef.current.activeChat?.sessionId !== lostSessionId) return true;
    if (!reopened) return false;
    const { history, session } = reopened;
    // Read now, not at disconnect time: the user may have typed during the retries.
    const draft = getDraft?.();
    setActiveChat({
      sessionId: session.sessionId,
      conversationId: convId,
      agent: chat.agent,
      cwd: session.cwd,
      title: chat.title,
      titleIsFallback: chat.titleIsFallback,
      initialMessages: history,
      initialSinceSeq: session.resumeFromSeq ?? 0,
      initialQueuedMessages: session.queuedMessages,
      initialSubagents: session.subagents,
      initialSideAgents: session.sideAgents,
      initialInterrupted: session.interrupted,
      initialDraft: draft && (draft.text || draft.images.length > 0) ? draft : undefined,
      model: session.model,
      chrome: session.chrome,
      effort: session.effort,
      effortPending: session.effortPending,
      disableSkills: session.disableSkills,
      safeMode: session.safeMode,
      billingMode: session.billingMode,
      enabledMcps: session.enabledMcps,
      supervisor: session.supervisor,
      worktreeBranch: session.worktreeBranch ?? chat.worktreeBranch,
      projectCwd: session.projectCwd ?? chat.projectCwd,
    });
    return true;
  };

  useEffect(() => {
    if (!scheduleToast) return;
    const timer = window.setTimeout(() => {
      setScheduleToast(null);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [scheduleToast]);

  const handleOpenScheduleSession = async (sessionId: string, job: ScheduleJob) => {
    const seq = ++tapRequestSeqRef.current;
    setShowSchedules(false);
    const currentChat = stateRef.current.activeChat;
    if (currentChat && currentChat.sessionId === sessionId) {
      return;
    }

    let agent: AgentType = 'native';
    let cwd = generalDir ?? projects[0]?.path ?? '';
    let model: string | undefined;
    let conversationId: string | undefined;
    let title = job.name;

    if (job.action.kind === 'new_session') {
      agent = job.action.agent;
      cwd = job.action.cwd;
      model = job.action.model;
    } else if (job.action.kind === 'shell') {
      cwd = job.action.cwd;
    } else {
      const pickBestNotif = (items: NotificationItem[]) =>
        items.find((n) => n.sessionId === sessionId && n.agent !== 'native') ??
        items.find((n) => n.sessionId === sessionId);

      let matchedNotif = pickBestNotif(unreadNotifications);
      if (!matchedNotif && client && typeof client.getNotifications === 'function') {
        try {
          const res = await client.getNotifications();
          matchedNotif = pickBestNotif(res.notifications);
        } catch {
          // Fall back gracefully when notification history is unavailable.
        }
      }
      if (seq !== tapRequestSeqRef.current) return;
      if (matchedNotif) {
        agent = matchedNotif.agent;
        if (matchedNotif.cwd) cwd = matchedNotif.cwd;
        conversationId = matchedNotif.conversationId;
        const matchedConv = conversationId
          ? stateRef.current.conversations.find(
              (c) => c.agent === matchedNotif.agent && c.id === conversationId,
            )
          : undefined;
        if (matchedConv?.title) title = matchedConv.title;
      }
    }

    setActiveChat({
      sessionId,
      conversationId,
      agent,
      cwd,
      title,
      model,
      initialMessages: [],
      initialSinceSeq: 0,
    });
  };

  const openQuickSchedule = (initial?: ScheduleFormInitial | null) => {
    setQuickScheduleInitial(initial ?? null);
    setShowQuickScheduleForm(true);
  };

  const handleOpenConversation = async (conv: ConversationSummary) => {
    if (!client) return;
    setError(null);
    setShowSchedules(false);
    try {
      const [history, session] = await Promise.all([
        client.getConversation(conv.agent, conv.id),
        client.createSession({
          agent: conv.agent,
          cwd: conv.cwd || generalDir || projects[0]?.path || '',
          conversationId: conv.id,
        }),
      ]);
      setActiveChat({
        sessionId: session.sessionId,
        conversationId: conv.id,
        agent: conv.agent,
        cwd: session.cwd,
        title: conv.title,
        initialMessages: history,
        initialSinceSeq: session.resumeFromSeq ?? 0,
        initialQueuedMessages: session.queuedMessages,
        initialSubagents: session.subagents,
        initialSideAgents: session.sideAgents,
        initialInterrupted: session.interrupted,
        model: session.model,
        chrome: session.chrome,
        effort: session.effort,
        effortPending: session.effortPending,
        disableSkills: session.disableSkills,
        safeMode: session.safeMode,
        billingMode: session.billingMode,
        enabledMcps: session.enabledMcps,
        supervisor: session.supervisor,
        worktreeBranch: session.worktreeBranch,
        projectCwd: session.projectCwd ?? conv.projectCwd,
      });
      client
        .markNotificationsRead({ conversationId: conv.id, sessionId: session.sessionId })
        .catch(() => {});
    } catch (err) {
      setError((err as Error).message || 'Failed to open conversation');
    }
  };

  const handleInitialPromptConsumed = useCallback(() => {
    setActiveChat((prev) =>
      prev && (prev.initialPrompt !== undefined || prev.initialImages !== undefined)
        ? { ...prev, initialPrompt: undefined, initialImages: undefined }
        : prev,
    );
  }, []);

  const handleInitialNoticeDismissed = useCallback(() => {
    setActiveChat((prev) =>
      prev && prev.initialNotice !== undefined ? { ...prev, initialNotice: undefined } : prev,
    );
  }, []);

  if (showSetup || !client) {
    return (
      <SetupScreen
        initialConfig={config}
        onConnected={handleConnected}
        onClose={client ? closeSettings : undefined}
        initialSection={setupSection}
        onBackHandlerChange={handleSettingsBackHandlerChange}
      />
    );
  }

  const unreadConversationIds = new Set(
    unreadNotifications.map((n) => n.conversationId).filter((id): id is string => Boolean(id)),
  );

  const openDrawer = () => {
    setShowDrawer(true);
    refreshData(client);
  };

  return (
    <div className="relative h-full w-full overflow-hidden bg-base">
      {scheduleToast && (
        <div
          role="status"
          className="fixed top-3 left-3 right-3 z-50 mx-auto max-w-md rounded-box bg-surface border border-default px-3.5 py-2.5 shadow-2xl shadow-black/60 flex items-center justify-between gap-2.5 safe-top"
        >
          <div className="min-w-0 flex-1">
            <p
              className={`text-[11px] font-semibold text-body dot ${
                isExternalApprovalNotification(scheduleToast)
                  ? 'before:bg-warning'
                  : scheduleToast.kind === 'schedule_failed'
                  ? 'before:bg-danger'
                  : scheduleToast.kind === 'schedule_completed'
                    ? 'before:bg-success'
                    : 'before:bg-(--text-color-muted)'
              }`}
            >
              {isExternalApprovalNotification(scheduleToast)
                ? 'Approval needed'
                : notificationKindLabel(scheduleToast.kind)}
            </p>
            <p className="text-xs text-body truncate">{scheduleToast.preview}</p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const toast = scheduleToast;
                setScheduleToast(null);
                void openChatFromNotification(client, {
                  notificationId: toast.id,
                  sessionId: toast.sessionId || undefined,
                  conversationId: toast.conversationId,
                  scheduleId: toast.scheduleId,
                  kind: toast.kind,
                  agent: toast.agent,
                  cwd: toast.cwd,
                  projectName: toast.projectName,
                });
              }}
              className="min-h-9 rounded-full bg-accent-soft hover:bg-(--border-color-strong) border border-strong px-2.5 text-[11px] font-semibold text-primary"
            >
              {scheduleToast.sessionId ? 'Open' : 'View'}
            </button>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => setScheduleToast(null)}
              className="min-h-9 rounded-full px-2 text-xs text-muted hover:text-primary"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {showSchedules ? (
        <SchedulesScreen
          jobs={schedules.jobs}
          runsByJob={schedules.runsByJob}
          runUpdatedSeq={schedules.runUpdatedSeq}
          loading={schedules.loading}
          error={schedules.error}
          projects={projects}
          generalDir={generalDir}
          activeSessionId={activeChat?.sessionId ?? null}
          activeSessionTitle={activeChat?.title}
          initialSelectedJobId={selectedScheduleId}
          onInitialSelectedConsumed={handleInitialSelectedScheduleConsumed}
          onBackHandlerChange={handleSchedulesBackHandlerChange}
          onOpenDrawer={openDrawer}
          onRefresh={schedules.refresh}
          onListModels={(agent) => client.listModels(agent)}
          onListGithubRepos={(cwd) => client.listScheduleGithubRepos(cwd)}
          onCreate={schedules.createSchedule}
          onUpdate={schedules.updateSchedule}
          onDelete={schedules.deleteSchedule}
          onPause={schedules.pauseSchedule}
          onResume={schedules.resumeSchedule}
          onRunNow={schedules.runScheduleNow}
          onLoadRuns={schedules.getScheduleRuns}
          onLoadHeldIssues={schedules.getScheduleHeldIssues}
          onReleaseHeldIssue={schedules.releaseScheduleHeldIssue}
          onDecideExternalApproval={schedules.decideExternalApproval}
          onOpenSession={handleOpenScheduleSession}
        />
      ) : activeChat ? (
        <ChatScreen
          key={activeChat.sessionId}
          client={client}
          sessionId={activeChat.sessionId}
          agent={activeChat.agent}
          cwd={activeChat.cwd}
          projectName={projectNameOf(activeChat)}
          title={activeChat.title}
          initialMessages={activeChat.initialMessages}
          initialSinceSeq={activeChat.initialSinceSeq}
          initialQueuedMessages={activeChat.initialQueuedMessages}
          initialSubagents={activeChat.initialSubagents}
          initialSideAgents={activeChat.initialSideAgents}
          initialInterrupted={activeChat.initialInterrupted}
          initialDraft={activeChat.initialDraft}
          conversationId={activeChat.conversationId}
          onSessionLost={handleSessionLost}
          initialModel={activeChat.model}
          initialChrome={activeChat.chrome}
          initialEffort={activeChat.effort}
          initialEffortPending={activeChat.effortPending}
          initialDisableSkills={activeChat.disableSkills}
          initialSafeMode={activeChat.safeMode}
          initialBillingMode={activeChat.billingMode}
          initialEnabledMcps={activeChat.enabledMcps}
          initialSupervisor={activeChat.supervisor}
          worktreeBranch={activeChat.worktreeBranch}
          projectCwd={activeChat.projectCwd}
          quota={quota && (activeChat.agent === 'agy' || activeChat.agent === 'claude') ? quota[activeChat.agent] : null}
          unreadCount={unreadConversationIds.size}
          onTurnComplete={() => refreshQuota(client, true)}
          initialPrompt={activeChat.initialPrompt}
          initialImages={activeChat.initialImages}
          onInitialPromptConsumed={handleInitialPromptConsumed}
          onNewChatHere={handleNewChatHere}
          onHandoff={handleHandoff}
          onHandoffCompleted={handleHandoffCompleted}
          initialNotice={activeChat.initialNotice}
          onInitialNoticeDismissed={handleInitialNoticeDismissed}
          onOpenDrawer={openDrawer}
          onNewChat={() => {
            setShowSchedules(false);
            setActiveChat(null);
          }}
          onOpenSettings={openSettings}
          onScheduleFollowUp={(draft, opts) =>
            openQuickSchedule({
              trigger: buildQuickScheduleTrigger({
                quotaReset: opts?.quotaReset,
                bucket: opts?.bucket,
              }),
              action: {
                kind: 'follow_up',
                sessionId: activeChat.sessionId,
                prompt: draft,
              },
            })
          }
          onBack={() => {
            setActiveChat(null);
            refreshData(client);
          }}
        />
      ) : (
        <NewChatPage
          voiceApi={client}
          projects={projects}
          generalDir={generalDir}
          conversations={conversations}
          onTogglePin={handleTogglePin}
          quota={quota}
          unreadCount={unreadConversationIds.size}
          loading={loading}
          creating={creatingSession}
          error={error}
          onOpenDrawer={openDrawer}
          onRefresh={() => refreshData(client, true)}
          onOpenSettings={openSettings}
          onStartChat={handleCreateSession}
          onScheduleDraft={(prefill) => openQuickSchedule(prefill)}
          onCreateProject={handleCreateProject}
          onListModels={(agent, opts) => client.listModels(agent, opts)}
          onGetNativeConfig={() => client.getNativeConfig()}
          onGetProviderKeys={() => client.getProviderKeys()}
          onGetExtensions={(agent) => client.getExtensions(agent)}
          onToggleExtension={(req) => client.toggleExtension(req)}
          verifyApi={{
            getProjectVerify: (path) => client.getProjectVerify(path),
            putProjectVerify: (path, settings) => client.putProjectVerify(path, settings),
          }}
        />
      )}

      <ChatsDrawer
        open={showDrawer}
        conversations={conversations}
        activeConversationId={activeChat?.conversationId}
        unreadConversationIds={unreadConversationIds}
        loading={loading}
        error={error}
        scheduleFeedback={scheduleFeedback}
        onDismissScheduleFeedback={() => setScheduleFeedback(null)}
        onClose={() => setShowDrawer(false)}
        onNewChat={() => {
          setShowSchedules(false);
          setActiveChat(null);
          setShowDrawer(false);
        }}
        onOpenConversation={handleOpenConversation}
        onRefresh={() => refreshData(client, true)}
        onOpenSettings={() => {
          setShowDrawer(false);
          openSettings();
        }}
        schedules={schedules.jobs}
        onOpenSchedules={() => {
          setActiveChat(null);
          setShowSchedules(true);
        }}
        onCreateSchedule={() => openQuickSchedule(null)}
        onSelectSchedule={(job) => {
          setActiveChat(null);
          setSelectedScheduleId(job.id);
          setShowSchedules(true);
        }}
        onRunScheduleNow={(job) => {
          setScheduleFeedback(null);
          void schedules.runScheduleNow(job.id).catch((err) => {
            setScheduleFeedback(describeActionFailure(err, 'Failed to trigger schedule'));
          });
        }}
      />

      <ScheduleFormSheet
        open={showQuickScheduleForm}
        initial={quickScheduleInitial}
        projects={projects}
        generalDir={generalDir}
        activeSessionId={activeChat?.sessionId ?? null}
        activeSessionTitle={activeChat?.title}
        onListModels={(agent) => client.listModels(agent)}
        onListGithubRepos={(cwd) => client.listScheduleGithubRepos(cwd)}
        onClose={() => {
          setShowQuickScheduleForm(false);
          setQuickScheduleInitial(null);
        }}
        onCreate={schedules.createSchedule}
        onUpdate={schedules.updateSchedule}
      />
    </div>
  );
}
