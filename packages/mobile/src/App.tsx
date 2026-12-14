import { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import type {
  AgentType,
  ChatMessage,
  ConversationSummary,
  CreateSessionRequest,
  ProjectInfo,
  QuotaResponse,
} from '@shellgui/shared';
import { ShellGuiClient, type ConnectionConfig } from './api/client';
import { loadConnectionConfig, saveConnectionConfig } from './store/connectionStore';
import { SetupScreen } from './screens/SetupScreen';
import { SessionsScreen } from './screens/SessionsScreen';
import { ChatScreen } from './screens/ChatScreen';
import { initNotifications } from './notifications';

interface ActiveChat {
  sessionId: string;
  agent: AgentType;
  cwd: string;
  title: string;
  initialMessages: ChatMessage[];
  initialSinceSeq: number;
  model?: string;
  chrome?: boolean;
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
      });
    } catch (err) {
      setError((err as Error).message || 'Failed to start session');
    }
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
        agent: conv.agent,
        cwd: session.cwd,
        title: conv.title,
        initialMessages: history,
        initialSinceSeq: session.resumeFromSeq ?? 0,
        model: session.model,
        chrome: session.chrome,
      });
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
        quota={quota ? quota[activeChat.agent] : null}
        onTurnComplete={() => refreshQuota(client, true)}
        onBack={() => {
          setActiveChat(null);
          refreshData(client);
        }}
      />
    );
  }

  return (
    <SessionsScreen
      conversations={conversations}
      projects={projects}
      quota={quota}
      loading={loading}
      error={error}
      showNewSheet={showNewSheet}
      onShowNewSheetChange={setShowNewSheet}
      onRefresh={() => refreshData(client, true)}
      onOpenConversation={handleOpenConversation}
      onCreateSession={handleCreateSession}
      onCreateProject={handleCreateProject}
      onOpenSettings={() => setShowSetup(true)}
    />
  );
}
