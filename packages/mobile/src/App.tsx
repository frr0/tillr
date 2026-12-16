import { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import type {
  AgentType,
  ChatMessage,
  ConversationSummary,
  CreateSessionRequest,
  EffortLevel,
  NotificationItem,
  ProjectInfo,
  QuotaResponse,
} from '@shellgui/shared';
import { ShellGuiClient, type ConnectionConfig } from './api/client';
import { loadConnectionConfig, saveConnectionConfig } from './store/connectionStore';
import { SetupScreen } from './screens/SetupScreen';
import { SessionsScreen } from './screens/SessionsScreen';
import { ChatScreen } from './screens/ChatScreen';
import {
  dismissSyncedNotifications,
  initNotifications,
  isAppInForeground,
  showSyncedNotification,
} from './notifications';

interface ActiveChat {
  sessionId: string;
  conversationId?: string;
  agent: AgentType;
  cwd: string;
  title: string;
  initialMessages: ChatMessage[];
  initialSinceSeq: number;
  model?: string;
  chrome?: boolean;
  effort?: EffortLevel;
  disableSkills?: boolean;
  enabledMcps?: string[];
  /** First message to send automatically (handoff from another agent). */
  initialPrompt?: string;
}

export function App() {
  const [config, setConfig] = useState<ConnectionConfig | null>(null);
  const [client, setClient] = useState<ShellGuiClient | null>(null);
  const [showSetup, setShowSetup] = useState(true);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [quota, setQuota] = useState<QuotaResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const [showNewSheet, setShowNewSheet] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState<NotificationItem[]>([]);

  const stateRef = useRef({ activeChat, showSetup, showNewSheet, client });
  stateRef.current = { activeChat, showSetup, showNewSheet, client };

  useEffect(() => {
    initNotifications();
    loadConnectionConfig().then((saved) => {
      if (saved) {
        setConfig(saved);
        try {
          setClient(new ShellGuiClient(saved));
          setShowSetup(false);
        } catch {
          setShowSetup(true);
        }
      }
    });
  }, []);

  const refreshQuota = useCallback(async (c: ShellGuiClient, force = false) => {
    try {
      setQuota(await c.getQuota(force));
    } catch {
      // Keep previous quota if fetch fails.
    }
  }, []);

  const refreshData = useCallback(
    async (c: ShellGuiClient, forceQuota = false) => {
      setLoading(true);
      try {
        const [convs, projs] = await Promise.all([c.listConversations(), c.listProjects()]);
        setConversations(convs);
        setProjects(projs);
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
      const { activeChat: chat, showSetup: setup, showNewSheet: sheet, client: c } = stateRef.current;
      if (sheet) {
        setShowNewSheet(false);
        return;
      }
      if (chat) {
        setActiveChat(null);
        if (c) refreshData(c);
        return;
      }
      if (setup && c) {
        setShowSetup(false);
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
    const nextClient = new ShellGuiClient(nextConfig);
    setConfig(nextConfig);
    setClient(nextClient);
    setShowSetup(false);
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

  const handleCreateSession = async (req: CreateSessionRequest) => {
    if (!client) return;
    setError(null);
    try {
      const created = await client.createSession(req);
      setActiveChat({
        sessionId: created.sessionId,
        agent: created.agent,
        cwd: created.cwd,
        title: `New ${created.agent} chat`,
        initialMessages: [],
        initialSinceSeq: created.resumeFromSeq ?? 0,
        model: created.model,
        chrome: created.chrome,
        effort: created.effort,
        disableSkills: created.disableSkills,
        enabledMcps: created.enabledMcps,
      });
    } catch (err) {
      setError((err as Error).message || 'Failed to start session');
    }
  };

  /** Continues the active chat with the other agent in a new session (other subscription). */
  const handleHandoff = async (target: AgentType, prompt: string) => {
    if (!client || !activeChat) return;
    const from = activeChat.agent;
    // Errors propagate to ChatScreen, which shows them in the chat's error banner.
    const created = await client.createSession({ agent: target, cwd: activeChat.cwd });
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
        disableSkills: created.disableSkills,
        enabledMcps: created.enabledMcps,
      initialPrompt: prompt,
    });
  };

  const handleOpenConversation = async (conv: ConversationSummary) => {
    if (!client) return;
    setError(null);
    try {
      const [history, session] = await Promise.all([
        client.getConversation(conv.agent, conv.id),
        client.createSession({
          agent: conv.agent,
          cwd: conv.cwd || '/home/francesco/Progetti',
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
        model: session.model,
        chrome: session.chrome,
        effort: session.effort,
        disableSkills: session.disableSkills,
        enabledMcps: session.enabledMcps,
      });
      client
        .markNotificationsRead({ conversationId: conv.id, sessionId: session.sessionId })
        .catch(() => {});
    } catch (err) {
      setError((err as Error).message || 'Failed to open conversation');
    }
  };

  if (showSetup || !client) {
    return <SetupScreen initialConfig={config} onConnected={handleConnected} />;
  }

  if (activeChat) {
    const projectName = activeChat.cwd.split('/').filter(Boolean).pop() ?? activeChat.cwd;
    return (
      <ChatScreen
        key={activeChat.sessionId}
        client={client}
        sessionId={activeChat.sessionId}
        agent={activeChat.agent}
        cwd={activeChat.cwd}
        projectName={projectName}
        title={activeChat.title}
        initialMessages={activeChat.initialMessages}
        initialSinceSeq={activeChat.initialSinceSeq}
        initialModel={activeChat.model}
        initialChrome={activeChat.chrome}
        initialEffort={activeChat.effort}
        initialDisableSkills={activeChat.disableSkills}
        initialEnabledMcps={activeChat.enabledMcps}
        quota={quota ? quota[activeChat.agent] : null}
        onTurnComplete={() => refreshQuota(client, true)}
        initialPrompt={activeChat.initialPrompt}
        onHandoff={handleHandoff}
        onBack={() => {
          setActiveChat(null);
          refreshData(client);
        }}
      />
    );
  }

  const unreadConversationIds = new Set(
    unreadNotifications.map((n) => n.conversationId).filter((id): id is string => Boolean(id)),
  );

  return (
    <SessionsScreen
      conversations={conversations}
      projects={projects}
      quota={quota}
      unreadConversationIds={unreadConversationIds}
      loading={loading}
      error={error}
      showNewSheet={showNewSheet}
      onShowNewSheetChange={setShowNewSheet}
      onRefresh={() => refreshData(client, true)}
      onOpenConversation={handleOpenConversation}
      onCreateSession={handleCreateSession}
      onCreateProject={handleCreateProject}
      onListModels={(agent) => client.listModels(agent)}
      onGetExtensions={(agent) => client.getExtensions(agent)}
      onToggleExtension={(req) => client.toggleExtension(req)}
      onOpenSettings={() => setShowSetup(true)}
    />
  );
}
