import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentQuota,
  AgentType,
  ChatMessage,
  CheckpointListItem,
  EffortLevel,
  ImageAttachment,
  NativeBillingMode,
  QueuedMessage,
  QuotaBucketId,
  ResolveMcpRequestBody,
  SequencedEvent,
  SessionSupervisorSettings,
  SideAgentInfo,
  SubagentInfo,
  TurnInterruption,
} from '@tillr/shared';
import {
  ArrowLeft,
  ArrowRightLeft,
  Check,
  Copy,
  Loader2,
  MoreVertical,
  Plus,
  SlidersHorizontal,
  Terminal,
  WifiOff,
} from 'lucide-react';
import type { TillrClient, StreamConnectionStatus } from '../api/client';
import {
  MessageBubble,
  collectChildTools,
  copyText,
  isLocalMarkdownLink,
  isToolTrackedInPanel,
} from '../components/MessageBubble';
import { Composer, type ComposerDraft, type QueuedComposerMessage } from '../components/Composer';
import { filterSlashCommands, type TillrAction, type SlashEntry } from '../slashCommands';
import type { SettingsSection } from './SetupScreen';
import { ChatSettingsBar, type LiveSessionSettings } from '../components/ChatSettingsBar';
import { WorktreeBadge } from '../components/WorktreeBadge';
import { isWorktree } from '../projectName';
import { ChatQuotaSummary, QuotaDetailsSheet, hasChatQuota } from '../components/QuotaStrip';
import { getDepletedQuota, quotaBucketForAgent } from '../schedules/scheduleFormat';
import { BottomSheet } from '../components/BottomSheet';
import { SlashHelpSheet } from '../components/SlashHelpSheet';
import { QuickTerminalSheet } from '../components/QuickTerminalSheet';
import {
  buildHandoffContext,
  buildHandoffPrompt,
  handoffSuggestionText,
  lastReplyHitUsageLimit,
} from '../handoff';
import {
  HandoffSheet,
  type HandoffContextMode,
  type HandoffSheetInitial,
} from '../components/HandoffSheet';
import { AgentIcon } from '../components/AgentIcon';
import { agentMeta } from '../agents';
import { TillrWordmark } from '../components/TillrLogo';
import { SubagentsPanel } from '../components/SubagentsPanel';
import { InterruptedNotice, RESUME_PROMPT } from '../components/InterruptedNotice';
import { ApprovalCard, type ApprovalRequest } from '../components/ApprovalCard';
import { BrowserBar } from '../components/BrowserBar';
import { useSessionBrowser } from '../components/useSessionBrowser';
import { QuestionCard, type QuestionRequest } from '../components/QuestionCard';
import {
  VerificationCard,
  applyVerificationEvent,
  deriveLiveVerification,
  markSupervisorFollowUp,
  type VerificationEntry,
} from '../components/VerificationCard';

import {
  BUTTON,
  DelegationCard,
  applyDelegationEvent,
  isDelegateToolCovered,
  markDelegationDiscarded,
  type DelegationEntry,
} from '../components/DelegationCard';

import {
  SideAgentCard,
  applySideEvent,
  failRunningSides,
  initSideState,
  toggleSide,
  markSideDiscarded,
  type SideEntry,
} from '../components/SideAgentCard';

export type { LiveVerification } from '../components/VerificationCard';

interface ChatScreenProps {
  client: TillrClient;
  sessionId: string;
  agent: AgentType;
  cwd?: string;
  projectName: string;
  title: string;
  initialMessages: ChatMessage[];
  initialSinceSeq?: number;
  initialQueuedMessages?: QueuedMessage[];
  initialSubagents?: SubagentInfo[];
  initialSideAgents?: SideAgentInfo[];
  /** Set when the daemon reports that the last turn of this conversation was cut off. */
  initialInterrupted?: TurnInterruption;
  conversationId?: string;
  /**
   * Called when the daemon no longer knows this session. Should reopen the conversation and
   * resolve true when the screen is being replaced; false shows the "go back" fallback.
   */
  onSessionLost?: (conversationId?: string, getDraft?: () => ComposerDraft) => Promise<boolean>;
  /** Unsent composer draft to restore, set only when this chat replaces its own lost session. */
  initialDraft?: ComposerDraft;
  initialModel?: string;
  initialChrome?: boolean;
  initialEffort?: EffortLevel;
  initialEffortPending?: boolean;
  initialDisableSkills?: boolean;
  initialSafeMode?: boolean;
  initialEnabledMcps?: string[];
  initialBillingMode?: NativeBillingMode;
  initialSupervisor?: SessionSupervisorSettings;
  worktreeBranch?: string;
  /** Main project folder for worktree sessions. */
  projectCwd?: string;
  quota?: AgentQuota | null;
  unreadCount?: number;
  onTurnComplete?: () => void;
  onBack: () => void;
  /** Opens the left slide-over chats drawer when tapping the top-left H logo. */
  onOpenDrawer?: () => void;
  /** Starts a new chat (wired to the + button next to the top-left logo). */
  onNewChat?: () => void;
  /** Opens the settings screen (slash /settings and /system). */
  onOpenSettings?: (section?: SettingsSection) => void;
  /** Sent once on mount (used to start a handed-off chat or first prompt from NewChatPage). */
  initialPrompt?: string;
  initialImages?: ImageAttachment[];
  /** Called once the initial prompt/images have been dispatched so remounts do not re-send them. */
  onInitialPromptConsumed?: () => void;
  /** Starts an empty chat with the same agent in the same folder. */
  onNewChatHere?: () => Promise<void>;
  /** Continue this chat with the other agent/subscription, passing the handoff prompt. */
  onHandoff?: (
    target: AgentType,
    prompt: string,
    model?: string,
    billingMode?: NativeBillingMode,
  ) => Promise<void>;
  /** The daemon created the handoff session; switch the UI to it (no initial message). */
  onHandoffCompleted?: (info: HandoffCompletedInfo) => void;
  /** One-off notice shown on mount (e.g. where the handoff note was saved). */
  initialNotice?: string;
  /** Called when the notice is dismissed so remounts do not show it again. */
  onInitialNoticeDismissed?: () => void;
  /** Opens the schedule form pre-populated as a follow-up to this session. */
  onScheduleFollowUp?: (
    draft: string,
    options?: { quotaReset?: boolean; bucket?: QuotaBucketId },
  ) => void;
}

export interface HandoffCompletedInfo {
  newSessionId: string;
  notePath: string;
  /** Harness the user picked for the new chat (defaults to the current one). */
  agent: AgentType;
  model?: string;
  billingMode?: NativeBillingMode;
}

interface ApprovalSummary {
  requestId: string;
  text: string;
  afterMessageCount: number;
}

function sortPendingApprovals(requests: Iterable<ApprovalRequest>): ApprovalRequest[] {
  return [...requests].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.seq - b.seq,
  );
}

function approvalSummaryText(
  request: ApprovalRequest,
  outcome: Extract<SequencedEvent['event'], { type: 'mcp_request_resolved' }>,
): string {
  const tool = request.tool ?? request.action;
  if (outcome.outcome === 'approved') {
    return `✓ ${tool} allowed ${outcome.scope === 'session' ? 'for session' : 'once'}`;
  }
  if (outcome.outcome === 'denied') return `✗ ${tool} denied`;
  if (outcome.outcome === 'timeout') return `⌛ ${tool} timed out`;
  if (outcome.outcome === 'cancelled') return `${tool} request cancelled`;
  return `${tool} request answered`;
}

function ApprovalSummaryRow({ summary }: { summary: ApprovalSummary }) {
  return (
    <div
      data-testid="approval-summary"
      className="rounded-box border border-default bg-surface px-3.5 py-2 text-xs text-muted"
    >
      {summary.text}
    </div>
  );
}

function normalizeUserTextForDedup(text: string): string {
  return text.replace(/\n*\[Attached image:[^\]]*\]/g, '').trim();
}

function normalizeCheckpointPrompt(text: string): string {
  return [...text.trim()].slice(0, 200).join('');
}

function settleRunningToolCalls(
  messages: ChatMessage[],
  finalStatus: 'done' | 'error' = 'done',
): ChatMessage[] {
  const hasRunning = messages.some(
    (m) => m.role === 'assistant' && m.toolCalls?.some((t) => t.status === 'running'),
  );
  if (!hasRunning) return messages;
  return messages.map((m) => {
    if (m.role !== 'assistant' || !m.toolCalls?.some((t) => t.status === 'running')) {
      return m;
    }
    return {
      ...m,
      toolCalls: m.toolCalls.map((t) =>
        t.status === 'running' ? { ...t, status: finalStatus } : t,
      ),
    };
  });
}

function safeDecodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function resolveLocalMarkdownHref(href: string, baseCwd?: string): string | null {
  const trimmed = href.trim();
  if (trimmed.toLowerCase().startsWith('file://')) {
    return trimmed;
  }

  const hashIdx = trimmed.indexOf('#');
  const rawPath = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : trimmed.slice(hashIdx);
  const decodedPath = safeDecodePath(rawPath);

  if (decodedPath.startsWith('/')) {
    return `${decodedPath}${fragment}`;
  }
  if (!baseCwd) return null;

  const stack = baseCwd.split('/').filter(Boolean);
  for (const segment of decodedPath.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return `/${stack.join('/')}${fragment}`;
}

export function ChatScreen({
  client,
  sessionId,
  agent,
  cwd,
  projectName,
  title,
  initialMessages,
  initialSinceSeq = 0,
  initialQueuedMessages = [],
  initialSubagents,
  initialSideAgents,
  initialInterrupted,
  conversationId,
  onSessionLost,
  initialDraft,
  initialModel,
  initialChrome = false,
  initialEffort,
  initialEffortPending,
  initialDisableSkills = false,
  initialSafeMode = false,
  initialEnabledMcps,
  initialBillingMode,
  initialSupervisor,
  worktreeBranch,
  projectCwd,
  quota = null,
  unreadCount = 0,
  onTurnComplete,
  onBack,
  onOpenDrawer,
  onNewChat,
  onOpenSettings,
  initialPrompt,
  initialImages,
  onInitialPromptConsumed,
  onNewChatHere,
  onHandoff,
  onHandoffCompleted,
  initialNotice,
  onInitialNoticeDismissed,
  onScheduleFollowUp,
}: ChatScreenProps) {
  const [currentModel, setCurrentModel] = useState(initialModel);
  const browser = useSessionBrowser(client, sessionId);
  const [liveSettings, setLiveSettings] = useState<LiveSessionSettings | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const messagesRef = useRef(messages);
  const checkpointsRef = useRef<CheckpointListItem[]>([]);
  const [messageCheckpoints, setMessageCheckpoints] = useState<Record<string, CheckpointListItem>>({});
  const messageSeqRef = useRef(new Map<string, number>());
  const messageForSeqRef = useRef(new Map<number, ChatMessage>());
  const checkpointRequestSeqRef = useRef(0);
  const pendingRewindSeqsRef = useRef(new Set<number>());
  const pendingRewindEventsRef = useRef(new Map<number, boolean>());
  const processedRewindsRef = useRef(new Map<number, 'event' | 'response'>());
  const [rewindTarget, setRewindTarget] = useState<CheckpointListItem | null>(null);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [rewindNotices, setRewindNotices] = useState<Record<number, { conversationRewound: boolean; restoredFiles: string[] }>>({});
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalSummaries, setApprovalSummaries] = useState<ApprovalSummary[]>([]);
  const [verifications, setVerifications] = useState<VerificationEntry[]>([]);
  const [delegations, setDelegations] = useState<DelegationEntry[]>([]);
  const [sides, setSides] = useState(() => initSideState(initialSideAgents, initialMessages));
  const [sideNotice, setSideNotice] = useState<string | null>(null);
  const [restoreDraft, setRestoreDraft] = useState<(ComposerDraft & { seq: number }) | null>(null);
  const queuedSendingRef = useRef(new Set<string>());
  useEffect(() => {
    if (!sideNotice) return;
    const timer = setTimeout(() => setSideNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [sideNotice]);
  /** Latest supervisor state; the settings-bar chip reads this. */
  const liveVerification = deriveLiveVerification(verifications);
  const pendingApprovalsRef = useRef(new Map<string, ApprovalRequest>());
  const resolvedApprovalIdsRef = useRef(new Set<string>());
  const closedApprovalIdsRef = useRef(new Set<string>());
  const [pendingQuestions, setPendingQuestions] = useState<QuestionRequest[]>([]);
  const pendingQuestionsRef = useRef(new Map<string, QuestionRequest>());
  const closedQuestionIdsRef = useRef(new Set<string>());
  const summarizedApprovalIdsRef = useRef(new Set<string>());
  const [copiedChat, setCopiedChat] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [subagents, setSubagents] = useState<SubagentInfo[]>(initialSubagents ?? []);
  const [queuedMessages, setQueuedMessages] = useState<QueuedComposerMessage[]>(initialQueuedMessages);
  const [draftInsert, setDraftInsert] = useState<{ text: string; seq: number } | null>(null);
  const [showTerminal, setShowTerminal] = useState(false);
  const [streamStatus, setStreamStatus] = useState<StreamConnectionStatus>('connecting');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffSeed, setHandoffSeed] = useState<{
    seq: number;
    initial: HandoffSheetInitial;
    context: string;
  } | null>(null);
  /** Last daemon handoff that failed; offered again as quick carry-over next to its error. */
  const [handoffRetry, setHandoffRetry] = useState<{
    error: string;
    agent: AgentType;
    model?: string;
    nextRequest: string;
  } | null>(null);
  const [handoffSuggestion, setHandoffSuggestion] = useState<{
    reason: 'context' | 'agent';
    contextPct?: number;
  } | null>(null);
  // The attempt belongs to its error banner: once that is gone or replaced, drop it.
  useEffect(() => {
    setHandoffRetry((retry) => (retry && retry.error === errorBanner ? retry : null));
  }, [errorBanner]);
  const [notice, setNotice] = useState<string | null>(initialNotice ?? null);
  const handoffWaitingRef = useRef(false);
  const [continuedInfo, setContinuedInfo] = useState<HandoffCompletedInfo | null>(null);
  const daemonHandoffTargetRef = useRef<{
    agent: AgentType;
    model?: string;
    billingMode?: NativeBillingMode;
    nextRequest: string;
  } | null>(null);
  const onHandoffCompletedRef = useRef(onHandoffCompleted);
  onHandoffCompletedRef.current = onHandoffCompleted;
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const [interrupted, setInterruptedState] = useState<TurnInterruption | null>(
    initialInterrupted ?? null,
  );
  const interruptedRef = useRef<TurnInterruption | null>(initialInterrupted ?? null);
  const setInterrupted = (value: TurnInterruption | null) => {
    interruptedRef.current = value;
    setInterruptedState(value);
  };
  const refreshCheckpoints = async () => {
    const requestSeq = ++checkpointRequestSeqRef.current;
    try {
      const response = await client.listCheckpoints(sessionId);
      if (requestSeq !== checkpointRequestSeqRef.current) return;
      const next = [...response.checkpoints].sort((a, b) => a.seq - b.seq);
      checkpointsRef.current = next;
      const mapped: Record<string, CheckpointListItem> = {};
      for (const [messageId, seq] of messageSeqRef.current) {
        const checkpoint = next.find((item) => item.seq === seq);
        if (checkpoint) mapped[messageId] = checkpoint;
      }
      const historyUsers = initialMessages.filter((message) => message.role === 'user');
      const usedSeqs = new Set(Object.values(mapped).map((item) => item.seq));
      for (const checkpoint of next) {
        if (usedSeqs.has(checkpoint.seq) || !checkpoint.label) continue;
        const normalizedLabel = normalizeCheckpointPrompt(checkpoint.label);
        const checkpointTime = Date.parse(checkpoint.createdAt);
        if (!Number.isFinite(checkpointTime)) continue;
        let nearestMessage: ChatMessage | undefined;
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const message of historyUsers) {
          if (mapped[message.id] || normalizeCheckpointPrompt(message.text) !== normalizedLabel) continue;
          const messageTime = Date.parse(message.createdAt);
          const distance = Math.abs(messageTime - checkpointTime);
          if (Number.isFinite(messageTime) && distance < nearestDistance) {
            nearestDistance = distance;
            nearestMessage = message;
          }
        }
        // History has no stream seq; require a matching prompt label and a close timestamp.
        if (!nearestMessage || nearestDistance > 2 * 60 * 1000) continue;
        mapped[nearestMessage.id] = checkpoint;
        messageSeqRef.current.set(nearestMessage.id, checkpoint.seq);
        messageForSeqRef.current.set(checkpoint.seq, nearestMessage);
        usedSeqs.add(checkpoint.seq);
      }
      setMessageCheckpoints(mapped);
    } catch {
      // A non-git workspace has no checkpoints; keep rewind controls hidden.
    }
  };
  const applyRewind = (
    seq: number,
    conversationRewound: boolean,
    restoredFiles: string[],
    prompt?: string,
    source: 'event' | 'response' = 'event',
  ) => {
    // After an HTTP response, swallow exactly one WS echo of the same rewind.
    if (source === 'event' && pendingRewindSeqsRef.current.has(seq)) return;
    if (source === 'event' && processedRewindsRef.current.get(seq) === 'response') {
      processedRewindsRef.current.delete(seq);
      return;
    }
    if (source === 'response') processedRewindsRef.current.set(seq, 'response');

    const checkpoint = checkpointsRef.current.find((item) => item.seq === seq);
    const entry = [...messageSeqRef.current.entries()].find(([, messageSeq]) => messageSeq === seq);
    const message = messageForSeqRef.current.get(seq) ?? (entry ? messagesRef.current.find((item) => item.id === entry[0]) : undefined);
    if (conversationRewound && message) {
      const messageIndex = messagesRef.current.findIndex((item) => item.id === message.id);
      if (messageIndex >= 0) {
        const truncatedLength = messageIndex;
        const messageId = message.id;
        setMessages((prev) => {
          const index = prev.findIndex((item) => item.id === messageId);
          return index >= 0 ? prev.slice(0, index) : prev;
        });
        setApprovalSummaries((previous) => previous.filter((summary) => summary.afterMessageCount <= truncatedLength));
        setVerifications((previous) => previous.filter((entry) => entry.afterMessageCount <= truncatedLength));
        setDelegations((previous) => previous.filter((entry) => entry.afterMessageCount <= truncatedLength));
        setSides((previous) => ({ ...previous, entries: previous.entries.filter((entry) => entry.afterMessageCount <= truncatedLength) }));
      }
      setDraftInsert((previous) => ({ text: prompt ?? message.text, seq: (previous?.seq ?? 0) + 1 }));
    }
    const noticeFiles = source === 'response' ? restoredFiles : (checkpoint?.filesChanged ?? restoredFiles);
    setRewindNotices((prev) => ({
      ...prev,
      [seq]: { conversationRewound, restoredFiles: noticeFiles },
    }));
    setRewindTarget(null);
    setRewindError(null);
    void refreshCheckpoints();
  };
  const confirmRewind = async () => {
    if (!rewindTarget || runningRef.current || rewinding) return;
    const seq = rewindTarget.seq;
    pendingRewindSeqsRef.current.add(seq);
    processedRewindsRef.current.delete(seq);
    setRewinding(true);
    setRewindError(null);
    try {
      const response = await client.rewindSession(sessionId, seq);
      applyRewind(
        seq,
        response.conversationRewound,
        response.restoredFiles,
        response.prompt,
        'response',
      );
    } catch (error) {
      const eventRewound = pendingRewindEventsRef.current.get(seq);
      if (eventRewound !== undefined) {
        pendingRewindSeqsRef.current.delete(seq);
        applyRewind(seq, eventRewound, checkpointsRef.current.find((item) => item.seq === seq)?.filesChanged ?? []);
      } else {
        const status = (error as Error & { status?: number }).status;
        setRewindError(status === 409
          ? "Can't rewind while the agent is working. Wait for the turn to finish."
          : (error as Error).message || 'Failed to rewind this turn.');
      }
    } finally {
      pendingRewindSeqsRef.current.delete(seq);
      pendingRewindEventsRef.current.delete(seq);
      setRewinding(false);
    }
  };
  const closeQuestion = (requestId: string) => {
    closedQuestionIdsRef.current.add(requestId);
    pendingQuestionsRef.current.delete(requestId);
    setPendingQuestions([...pendingQuestionsRef.current.values()].sort((a, b) => a.seq - b.seq));
  };

  useEffect(() => {
    if (!rewindTarget || rewinding) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setRewindTarget(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [rewindTarget, rewinding]);

  const [resuming, setResuming] = useState(false);
  const resumingRef = useRef(false);
  const conversationIdRef = useRef(conversationId);
  const draftRef = useRef<ComposerDraft>(initialDraft ?? { text: '', images: [] });
  const onSessionLostRef = useRef(onSessionLost);
  onSessionLostRef.current = onSessionLost;
  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const lastSeqRef = useRef(initialSinceSeq);
  /** Seq of the user_message replayed when reopening a chat mid-turn (see resumeFromSeq). */
  const resumeUserSeqRef = useRef(initialSinceSeq + 1);
  const latestAssistantTextRef = useRef('');
  const startNewAssistantRef = useRef(false);
  const queuedRef = useRef<QueuedComposerMessage[]>(initialQueuedMessages);
  const sendNowRef = useRef<(text: string, images?: ImageAttachment[]) => Promise<boolean>>(async () => true);

  useEffect(() => {
    queuedRef.current = queuedMessages;
  }, [queuedMessages]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const closeApproval = (requestId: string) => {
    closedApprovalIdsRef.current.add(requestId);
    pendingApprovalsRef.current.delete(requestId);
    setPendingApprovals(sortPendingApprovals(pendingApprovalsRef.current.values()));
  };

  useEffect(() => {
    void refreshCheckpoints();
  }, [client, sessionId]);

  useEffect(() => {
    const conn = client.connectStream(sessionId, lastSeqRef.current, {
      onStatus: (status) => {
        setStreamStatus(status);
        // `browser_status` is never replayed.
        if (status === 'connected') browser.refresh();
      },
      onSessionLost: () => {
        setSubagents([]);
        setSides(failRunningSides);
        pendingApprovalsRef.current.clear();
        setPendingApprovals([]);
        pendingQuestionsRef.current.clear();
        setPendingQuestions([]);
        runningRef.current = false;
        setRunning(false);
        setMessages((prev) => settleRunningToolCalls(prev, 'done'));
        const showFallback = () =>
          setErrorBanner('Daemon restarted — go back and reopen the chat to resume.');
        const reopen = onSessionLostRef.current;
        if (!reopen) {
          showFallback();
          return;
        }
        reopen(conversationIdRef.current, () => draftRef.current).then(
          (reopened) => {
            if (!reopened) showFallback();
          },
          showFallback,
        );
      },
      onEvent: (seqEv: SequencedEvent) => {
        if (seqEv.seq <= lastSeqRef.current) return;
        lastSeqRef.current = seqEv.seq;
        const ev = seqEv.event;
        if (ev.type === 'browser_status') {
          browser.applyLive(ev.browser);
          return;
        }
        if (ev.type === 'session_settings') {
          setLiveSettings({
            seq: seqEv.seq,
            model: ev.model,
            effort: ev.effort,
            effortPending: ev.effortPending,
          });
          return;
        }
        if (ev.type === 'approval_requested') {
          if (
            !resolvedApprovalIdsRef.current.has(ev.requestId) &&
            !closedApprovalIdsRef.current.has(ev.requestId) &&
            !pendingApprovalsRef.current.has(ev.requestId)
          ) {
            pendingApprovalsRef.current.set(ev.requestId, {
              ...ev,
              timestamp: seqEv.timestamp,
              seq: seqEv.seq,
            });
          }
          setPendingApprovals(sortPendingApprovals(pendingApprovalsRef.current.values()));
          return;
        }
        if (ev.type === 'mcp_request_resolved') {
          if (pendingQuestionsRef.current.has(ev.requestId)) {
            closeQuestion(ev.requestId);
            return;
          }
          const pending = pendingApprovalsRef.current.get(ev.requestId);
          if (!pending) return;
          pendingApprovalsRef.current.delete(ev.requestId);
          resolvedApprovalIdsRef.current.add(ev.requestId);
          setPendingApprovals(sortPendingApprovals(pendingApprovalsRef.current.values()));
          if (!summarizedApprovalIdsRef.current.has(ev.requestId)) {
            summarizedApprovalIdsRef.current.add(ev.requestId);
            setApprovalSummaries((prev) => [
              ...prev,
              {
                requestId: ev.requestId,
                text: approvalSummaryText(pending, ev),
                afterMessageCount: messagesRef.current.length,
              },
            ]);
          }
          return;
        }
        if (ev.type === 'user_question') {
          if (
            !closedQuestionIdsRef.current.has(ev.requestId) &&
            !pendingQuestionsRef.current.has(ev.requestId)
          ) {
            pendingQuestionsRef.current.set(ev.requestId, {
              ...ev,
              timestamp: seqEv.timestamp,
              seq: seqEv.seq,
            });
            setPendingQuestions([...pendingQuestionsRef.current.values()].sort((a, b) => a.seq - b.seq));
          }
          return;
        }
        if (ev.type === 'verification') {
          const afterMessageCount = messagesRef.current.length;
          setVerifications((previous) => applyVerificationEvent(previous, ev, seqEv.seq, afterMessageCount));
          return;
        }
        if (ev.type === 'delegation_started' || ev.type === 'delegation_progress' || ev.type === 'delegation_finished') {
          const afterMessageCount = messagesRef.current.length;
          setDelegations((previous) => applyDelegationEvent(previous, ev, seqEv.seq, afterMessageCount));
          return;
        }
        if (ev.type === 'side_started' || ev.type === 'side_progress' || ev.type === 'side_finished') {
          const afterMessageCount = messagesRef.current.length;
          setSides((previous) => applySideEvent(previous, ev, afterMessageCount));
          return;
        }
        if (ev.type === 'rewound') {
          if (pendingRewindSeqsRef.current.has(ev.seq)) {
            pendingRewindEventsRef.current.set(ev.seq, ev.conversationRewound);
            return;
          }
          const checkpoint = checkpointsRef.current.find((item) => item.seq === ev.seq);
          applyRewind(ev.seq, ev.conversationRewound, checkpoint?.filesChanged ?? []);
          return;
        }
        if (ev.type === 'user_message') {
          const isRunning = runningRef.current;
          setInterrupted(null);
          if (!isRunning) {
            startNewAssistantRef.current = true;
          }
          const evNorm = normalizeUserTextForDedup(ev.text);
          const userMessage: ChatMessage = {
            id: `user-ev-${seqEv.seq}`,
            role: 'user',
            text: ev.text,
            images: ev.images,
            ...(ev.source ? { source: ev.source } : {}),
            createdAt: seqEv.timestamp,
          };
          if (ev.source === 'supervisor') setVerifications((previous) => markSupervisorFollowUp(previous));
          // The kept message always gets the deterministic ID `user-ev-${seq}`, so seq maps stay
          // correct however the dedup resolves. The updater is pure (safe to re-run).
          const keptId = userMessage.id;
          const rename = (message: ChatMessage): ChatMessage => (message.id === keptId ? message : { ...message, id: keptId });
          setMessages((previous) => {
            // Dedup against any trailing run of consecutive user messages.
            for (let i = previous.length - 1; i >= 0 && previous[i].role === 'user'; i--) {
              if (normalizeUserTextForDedup(previous[i].text) === evNorm) {
                return previous.map((message, index) => (index === i ? rename(message) : message));
              }
            }
            // Mid-turn reopen: history already contains [User(ev.text), Assistant(partial)...].
            // Drop the partial assistant tail so the live WebSocket replay replaces it cleanly.
            let lastUser = previous.length - 1;
            while (lastUser >= 0 && previous[lastUser].role === 'assistant') lastUser--;
            const tailMatches =
              lastUser >= 0 &&
              lastUser < previous.length - 1 &&
              normalizeUserTextForDedup(previous[lastUser].text) === evNorm;
            if (seqEv.seq === resumeUserSeqRef.current && tailMatches) {
              return [...previous.slice(0, lastUser), rename(previous[lastUser])];
            }
            // A duplicate while running must preserve the active assistant bubble.
            if (isRunning && tailMatches) {
              return previous.map((message, index) => (index === lastUser ? rename(message) : message));
            }
            return [...previous, userMessage];
          });
          messageSeqRef.current.set(keptId, seqEv.seq);
          messageForSeqRef.current.set(seqEv.seq, userMessage);
          const checkpoint = checkpointsRef.current.find((item) => item.seq === seqEv.seq);
          if (checkpoint) setMessageCheckpoints((prev) => ({ ...prev, [keptId]: checkpoint }));
          return;
        }
        if (ev.type === 'handoff_suggested') {
          setHandoffSuggestion({ reason: ev.reason, contextPct: ev.contextPct });
          return;
        }
        if (ev.type === 'handoff_failed') {
          const attempt = handoffWaitingRef.current ? daemonHandoffTargetRef.current : null;
          if (attempt) setHandoffRetry({ ...attempt, error: ev.error });
          handoffWaitingRef.current = false;
          setHandoffBusy(false);
          setHandoffOpen(false);
          setErrorBanner(ev.error);
          return;
        }
        if (ev.type === 'handoff_completed') {
          const waiting = handoffWaitingRef.current;
          const picked = waiting ? daemonHandoffTargetRef.current : null;
          handoffWaitingRef.current = false;
          setHandoffBusy(false);
          setHandoffOpen(false);
          setHandoffSuggestion(null);
          setHandoffRetry(null);
          const info: HandoffCompletedInfo = {
            newSessionId: ev.newSessionId,
            notePath: ev.notePath,
            agent: ev.agent,
            model: ev.model,
            billingMode: picked && picked.agent === ev.agent ? picked.billingMode : undefined,
          };
          // Only switch when this client asked for the handoff; replays and other clients get an Open button.
          if (waiting) onHandoffCompletedRef.current?.(info);
          else setContinuedInfo(info);
          return;
        }
        if (ev.type === 'queue_updated') {
          queuedRef.current = ev.queue;
          setQueuedMessages(ev.queue);
          return;
        }
        if (ev.type === 'subagents_updated') {
          setSubagents(ev.subagents);
          return;
        }
        if (ev.type === 'status_change') {
          runningRef.current = ev.status === 'running';
          setRunning(ev.status === 'running');
          if (ev.status === 'running') {
            setInterrupted(null);
            setErrorBanner(null);
            latestAssistantTextRef.current = '';
          } else {
            setMessages((prev) => settleRunningToolCalls(prev, 'done'));
          }
          return;
        }
        if (ev.type === 'error') {
          runningRef.current = false;
          setRunning(false);
          setErrorBanner(ev.message);
          setMessages((prev) => settleRunningToolCalls(prev, 'error'));
          return;
        }
        if (ev.type === 'turn_complete') {
          if (ev.conversationId) conversationIdRef.current = ev.conversationId;
          runningRef.current = false;
          setRunning(false);
          startNewAssistantRef.current = true;
          onTurnComplete?.();
          void refreshCheckpoints();
          // Safety net: settle any still-running tool cards across assistant messages
          const { usage } = ev;
          setMessages((prev) => {
            const settled = settleRunningToolCalls(prev, 'done');
            const last = settled[settled.length - 1];
            if (!usage || last?.role !== 'assistant') return settled;
            return [...settled.slice(0, -1), { ...last, usage }];
          });
          return;
        }

        if (ev.type === 'turn_interrupted') {
          runningRef.current = false;
          setRunning(false);
          setInterrupted({ reason: ev.reason, at: ev.at });
          return;
        }

        if (ev.type === 'session_started') {
          if (ev.conversationId) conversationIdRef.current = ev.conversationId;
          return;
        }

        if (ev.type === 'tool_result') {
          setMessages((prev) => {
            for (let i = prev.length - 1; i >= 0; i--) {
              const msg = prev[i];
              if (msg.role !== 'assistant' || !msg.toolCalls) continue;
              const idx = msg.toolCalls.findIndex((t) => t.id === ev.id);
              if (idx === -1) continue;
              const next = [...prev];
              const nextTools = [...msg.toolCalls];
              nextTools[idx] = {
                ...nextTools[idx],
                output: ev.output,
                status: ev.isError ? 'error' : 'done',
              };
              next[i] = { ...msg, toolCalls: nextTools };
              return next;
            }
            return prev;
          });
          return;
        }

        if (ev.type === 'tool_use' && ev.parentToolUseId) {
          const parentId = ev.parentToolUseId;
          setMessages((prev) => {
            if (prev.some((msg) => msg.role === 'assistant' && msg.toolCalls?.some((t) => t.id === ev.id))) {
              return prev;
            }
            const next = [...prev];
            const childBlock = {
              id: ev.id,
              name: ev.name,
              input: ev.input,
              status: 'running' as const,
              parentToolUseId: parentId,
            };
            for (let i = next.length - 1; i >= 0; i--) {
              const msg = next[i];
              if (msg.role !== 'assistant' || !msg.toolCalls) continue;
              if (msg.toolCalls.some((t) => t.id === parentId)) {
                next[i] = { ...msg, toolCalls: [...msg.toolCalls, childBlock] };
                return next;
              }
            }
            // Fallback: attach to the last assistant message without adding to `parts`
            // so child tools never render flat in the main timeline.
            for (let i = next.length - 1; i >= 0; i--) {
              const msg = next[i];
              if (msg.role !== 'assistant') continue;
              next[i] = { ...msg, toolCalls: [...(msg.toolCalls ?? []), childBlock] };
              return next;
            }
            next.push({
              id: `asst-${seqEv.seq}`,
              role: 'assistant',
              text: '',
              toolCalls: [childBlock],
              createdAt: seqEv.timestamp,
            });
            return next;
          });
          return;
        }

        // Decide outside the updater: React may run updaters lazily or twice, so they must not
        // read or mutate refs.
        const startNew = startNewAssistantRef.current;
        startNewAssistantRef.current = false;
        setMessages((prev) => {
          const next = [...prev];
          let last = next[next.length - 1];
          if (startNew || !last || last.role !== 'assistant') {
            last = {
              id: `asst-${seqEv.seq}`,
              role: 'assistant',
              text: '',
              parts: [],
              createdAt: seqEv.timestamp,
            };
            next.push(last);
          } else {
            last = {
              ...last,
              toolCalls: last.toolCalls ? [...last.toolCalls] : undefined,
              parts: last.parts ? [...last.parts] : undefined,
            };
            next[next.length - 1] = last;
          }

          if (ev.type === 'text_delta') {
            last.parts ??= last.text ? [{ type: 'text', text: last.text }] : [];
            const prevPart = last.parts[last.parts.length - 1];
            if (prevPart && prevPart.type === 'tool') {
              if (last.text && !last.text.endsWith('\n') && !ev.text.startsWith('\n')) {
                last.text += '\n\n';
              }
              last.text += ev.text;
              const trimmedLeading = ev.text.replace(/^\n+/, '');
              if (trimmedLeading) {
                last.parts.push({ type: 'text', text: trimmedLeading });
              }
            } else {
              last.text += ev.text;
              if (prevPart && prevPart.type === 'text') {
                last.parts[last.parts.length - 1] = {
                  type: 'text',
                  text: prevPart.text + ev.text,
                };
              } else {
                const trimmedLeading = ev.text.replace(/^\n+/, '');
                if (trimmedLeading) {
                  last.parts.push({ type: 'text', text: trimmedLeading });
                }
              }
            }
            latestAssistantTextRef.current = last.text;
          } else if (ev.type === 'thinking_delta') {
            last.thinking = (last.thinking ?? '') + ev.text;
          } else if (ev.type === 'tool_use') {
            last.toolCalls ??= [];
            last.toolCalls.push({
              id: ev.id,
              name: ev.name,
              input: ev.input,
              status: 'running',
            });
            last.parts ??= last.text ? [{ type: 'text', text: last.text }] : [];
            last.parts.push({ type: 'tool', toolId: ev.id });
          } else if (ev.type === 'question_options') {
            if (ev.options.length === 0) {
              // Empty list retires stale quick replies from an earlier question tool.
              for (const m of next) if (m.questionOptions) m.questionOptions = undefined;
            } else {
              last.questionOptions = ev.options;
            }
          }

          return next;
        });
      },
    });

    return () => conn.close();
  }, [client, sessionId]);

  useEffect(() => {
    if (autoScrollRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, running, approvalSummaries, verifications, delegations, sides]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distanceFromBottom < 80;
  };

  useEffect(() => {
    if (showTerminal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = listRef.current;
      if (!el) return;

      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest('[role="dialog"]')) return;

      const tag = target?.tagName;
      const isTextarea = tag === 'TEXTAREA';
      const isEditable = Boolean(
        target && (tag === 'INPUT' || isTextarea || tag === 'SELECT' || target.isContentEditable),
      );

      const isPageKey = e.key === 'PageUp' || e.key === 'PageDown';
      const isArrowOrEdge =
        e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End';
      if (!isPageKey && !isArrowOrEdge) return;

      if (isEditable) {
        // Allow PageUp/PageDown to scroll the chat when the composer textarea doesn't overflow.
        if (!(isPageKey && isTextarea && target && target.scrollHeight <= target.clientHeight)) {
          return;
        }
      }

      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const lineStep = 64;
      const pageStep = Math.max(120, Math.round(el.clientHeight * 0.85));

      let nextTop = el.scrollTop;
      if (e.key === 'ArrowUp') {
        nextTop = Math.max(0, el.scrollTop - lineStep);
      } else if (e.key === 'ArrowDown') {
        nextTop = Math.min(maxScroll, el.scrollTop + lineStep);
      } else if (e.key === 'PageUp') {
        nextTop = Math.max(0, el.scrollTop - pageStep);
      } else if (e.key === 'PageDown') {
        nextTop = Math.min(maxScroll, el.scrollTop + pageStep);
      } else if (e.key === 'Home') {
        nextTop = 0;
      } else if (e.key === 'End') {
        nextTop = maxScroll;
      }

      e.preventDefault();
      el.scrollTop = nextTop;
      autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showTerminal]);

  /** Resolves true once the daemon accepted the message. */
  const sendImmediately = async (text: string, images?: ImageAttachment[]): Promise<boolean> => {
    setErrorBanner(null);
    const previousInterruption = interruptedRef.current;
    setInterrupted(null);
    autoScrollRef.current = true;
    const optimisticMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text,
      images,
      createdAt: new Date().toISOString(),
    };
    const optimisticId = optimisticMessage.id;
    setMessages((prev) => [...prev, optimisticMessage]);
    try {
      if (images && images.length > 0) {
        await client.sendMessage(sessionId, text, images);
      } else {
        await client.sendMessage(sessionId, text);
      }
    } catch (err) {
      setMessages((prev) => prev.filter((message) => message.id !== optimisticId));
      setErrorBanner((err as Error).message || 'Failed to send message');
      // No new turn started, so the chat is still cut off.
      if (previousInterruption && !runningRef.current) setInterrupted(previousInterruption);
      return false;
    }
    return true;
  };
  sendNowRef.current = sendImmediately;

  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if ((!initialPrompt && (!initialImages || initialImages.length === 0)) || initialPromptSentRef.current) return;
    initialPromptSentRef.current = true;
    onInitialPromptConsumed?.();
    void sendNowRef.current(initialPrompt ?? '', initialImages);
  }, [initialPrompt, initialImages, onInitialPromptConsumed]);

  const openHandoffSheet = (initial: HandoffSheetInitial) => {
    if (handoffBusy) return;
    const context = onHandoff ? buildHandoffContext(messages) : '';
    const summaryAvailable = Boolean(onHandoffCompleted);
    if (!summaryAvailable && !context) return;
    // Fall back to the other way of carrying context over when the requested one cannot be used.
    const mode: HandoffContextMode =
      initial.mode === 'summary'
        ? summaryAvailable ? 'summary' : 'quick'
        : context ? 'quick' : 'summary';
    setErrorBanner(null);
    setHandoffRetry(null);
    setHandoffSeed((previous) => ({
      seq: (previous?.seq ?? 0) + 1,
      initial: { ...initial, mode },
      context,
    }));
    setHandoffOpen(true);
  };
  /** Explicit "Handoff…" entry points: same agent, summary note. */
  const openHandoff = () => openHandoffSheet({ agent, mode: 'summary' });
  /** "Switch subscription" entry points: pick the agent, no extra tokens. */
  const openQuickHandoff = () => openHandoffSheet({ agent: null, mode: 'quick' });
  // Native sessions bill per mode: list models for the same mode the new session will use.
  const handoffBillingRef = useRef<NativeBillingMode | undefined>(undefined);
  const listHandoffModels = useCallback(
    async (target: AgentType) => {
      handoffBillingRef.current = undefined;
      if (target !== 'native') return client.listModels(target);
      const cfg = await client.getNativeConfig().catch(() => null);
      const billingMode: NativeBillingMode = cfg?.billingMode ?? 'api-key';
      handoffBillingRef.current = billingMode;
      return client.listModels(target, { billingMode });
    },
    [client],
  );
  const confirmDaemonHandoff = async (target: AgentType, nextRequest: string, model?: string) => {
    if (handoffBusy) return;
    const billingMode = target === 'native' ? handoffBillingRef.current : undefined;
    const attempt = { agent: target, model, billingMode, nextRequest };
    daemonHandoffTargetRef.current = attempt;
    handoffWaitingRef.current = true;
    setHandoffBusy(true);
    setErrorBanner(null);
    try {
      await client.handoffSession(sessionId, {
        agent: target,
        ...(model ? { model } : {}),
        ...(initialEffort ? { effort: initialEffort } : {}),
        ...(billingMode ? { billingMode } : {}),
        ...(nextRequest.trim() ? { nextRequest: nextRequest.trim() } : {}),
      });
      // Stays busy ("Preparing handoff note…") until handoff_completed / handoff_failed arrives.
    } catch (err) {
      const error = (err as Error).message || 'Failed to start handoff';
      handoffWaitingRef.current = false;
      setHandoffBusy(false);
      setHandoffOpen(false);
      setHandoffRetry({ ...attempt, error });
      setErrorBanner(error);
    }
  };
  const confirmQuickHandoff = async (target: AgentType, nextRequest: string, model?: string) => {
    if (!onHandoff || !handoffSeed || handoffBusy) return;
    setHandoffBusy(true);
    setErrorBanner(null);
    try {
      await onHandoff(
        target,
        buildHandoffPrompt(agent, cwd ?? projectName, handoffSeed.context, nextRequest),
        model,
        target === 'native' ? handoffBillingRef.current : undefined,
      );
      setHandoffOpen(false);
    } catch (err) {
      setHandoffOpen(false);
      setErrorBanner((err as Error).message || `Failed to start ${target} session`);
    } finally {
      setHandoffBusy(false);
    }
  };
  const confirmHandoff = (
    target: AgentType,
    mode: HandoffContextMode,
    nextRequest: string,
    model?: string,
  ) => (mode === 'summary' ? confirmDaemonHandoff : confirmQuickHandoff)(target, nextRequest, model);
  const retryAsQuick =
    handoffRetry && handoffRetry.error === errorBanner && onHandoff && buildHandoffContext(messages)
      ? handoffRetry
      : null;
  const [startingHere, setStartingHere] = useState(false);
  const startNewChatHere = async () => {
    if (!onNewChatHere || startingHere) return;
    setStartingHere(true);
    setErrorBanner(null);
    try {
      await onNewChatHere();
    } catch (err) {
      setErrorBanner((err as Error).message || 'Failed to start a new chat');
      setStartingHere(false);
    }
  };
  const copyChat = async () => {
    const transcript = messages
      .filter((m) => m.text.trim())
      .map((m) => `## ${m.role === 'user' ? 'User' : 'Assistant'}\n\n${m.text.trim()}`)
      .join('\n\n---\n\n');
    if (!transcript) return;
    await copyText(transcript);
    setCopiedChat(true);
    setTimeout(() => setCopiedChat(false), 1800);
  };
  const menuRowClass =
    'w-full min-h-[52px] flex items-center gap-3 px-4 py-3 text-left text-sm font-medium text-primary hover:bg-elevated active:bg-elevated disabled:opacity-50 transition-colors';
  /** Close the menu first so the next sheet takes over focus and Escape handling. */
  const fromMenu = (action: () => void) => () => {
    setShowMenu(false);
    action();
  };
  const hasHandoffRow = Boolean(onHandoff) && messages.length > 0;
  const showHandoffItem = Boolean(onHandoffCompleted) || hasHandoffRow;
  const worktree = Boolean(cwd) && isWorktree({ cwd: cwd!, projectCwd });
  const childToolsByParent = useMemo(() => collectChildTools(messages), [messages]);
  const hasRunningSubagents = subagents.some((a) => a.status === 'running');
  const hasRunningMainTool = useMemo(
    () =>
      messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.toolCalls?.some(
            (t) =>
              t.status === 'running' &&
              !t.parentToolUseId &&
              !isDelegateToolCovered(t, delegations) &&
              !isToolTrackedInPanel(t, subagents),
          ),
      ),
    [messages, delegations, subagents],
  );
  const showThinkingPill = running && !hasRunningMainTool && !hasRunningSubagents;
  const showLimitBanner = Boolean(onHandoff) && !running && lastReplyHitUsageLimit(messages);

  const handleSend = async (text: string, images?: ImageAttachment[]) => {
    if (running || queuedRef.current.length > 0) {
      setErrorBanner(null);
      const pendingId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const optimistic: QueuedComposerMessage = { id: pendingId, text, images };
      const updated = [...queuedRef.current, optimistic];
      queuedRef.current = updated;
      setQueuedMessages(updated);
      try {
        const res = await client.enqueueMessage(sessionId, text, images);
        queuedRef.current = res.queue;
        setQueuedMessages(res.queue);
      } catch (err) {
        const reverted = queuedRef.current.filter((m) => m.id !== pendingId);
        queuedRef.current = reverted;
        setQueuedMessages(reverted);
        setErrorBanner((err as Error).message || 'Failed to queue message');
      }
      return;
    }
    await sendImmediately(text, images);
  };

  const handleResume = async () => {
    if (resumingRef.current || !interruptedRef.current) return;
    resumingRef.current = true;
    setResuming(true);
    try {
      if (running || queuedRef.current.length > 0) await handleSend(RESUME_PROMPT);
      else await sendImmediately(RESUME_PROMPT);
    } finally {
      resumingRef.current = false;
      setResuming(false);
    }
  };

  const applyQueue = (queue: QueuedComposerMessage[]) => {
    queuedRef.current = queue;
    setQueuedMessages(queue);
  };

  /** Resolves false when nothing was sent, so the caller can restore the draft. */
  const handleInterruptSend = async (text: string, images?: ImageAttachment[]): Promise<boolean> => {
    setErrorBanner(null);
    try {
      const res = await client.interruptAndSend(sessionId, text, images);
      applyQueue(res.queue);
      return true;
    } catch (err) {
      setErrorBanner((err as Error).message || 'Failed to interrupt turn');
      return false;
    }
  };

  const handleSendSide = async (text: string, images?: ImageAttachment[]): Promise<boolean> => {
    setErrorBanner(null);
    setSideNotice(null);
    try {
      const res = await client.sendSide(sessionId, text, images);
      applyQueue(res.queue);
      if (res.outcome === 'queued') {
        setSideNotice(res.reason ? `Added to the queue: ${res.reason}` : 'Added to the queue.');
        return true;
      }
      autoScrollRef.current = true;
      if (res.side) {
        const side = res.side;
        const afterMessageCount = messagesRef.current.length;
        setSides((previous) => applySideEvent(previous, { type: 'side_started', side }, afterMessageCount));
      } else {
        setInterrupted(null);
      }
      return true;
    } catch (err) {
      const { status, message } = err as Error & { status?: number };
      // A daemon without the route answers 404 too, but not with a "Session not found".
      setErrorBanner(status === 404 && !/session/i.test(message)
        ? 'This daemon does not support Send now yet. Update the tillr daemon, or use Queue or Stop & send.'
        : message || 'Failed to send message');
      return false;
    }
  };

  /** Takes an item off the queue before sending it elsewhere, so it can only run once. */
  const sendQueued = async (
    id: string,
    send: (text: string, images?: ImageAttachment[]) => Promise<boolean>,
  ) => {
    const item = queuedRef.current.find((m) => m.id === id);
    if (!item || id.startsWith('pending-') || queuedSendingRef.current.has(id)) return;
    queuedSendingRef.current.add(id);
    const previous = queuedRef.current;
    applyQueue(previous.filter((m) => m.id !== id));
    try {
      let res;
      try {
        res = await client.removeQueuedMessage(sessionId, id);
      } catch (err) {
        applyQueue(previous);
        setErrorBanner((err as Error).message || 'Failed to remove queued message');
        return;
      }
      applyQueue(res.queue);
      if (!res.removed || (await send(item.text, item.images))) return;
      try {
        applyQueue((await client.enqueueMessage(sessionId, item.text, item.images)).queue);
      } catch {
        setRestoreDraft((prev) => ({ text: item.text, images: item.images ?? [], seq: (prev?.seq ?? 0) + 1 }));
      }
    } finally {
      queuedSendingRef.current.delete(id);
    }
  };
  const sendQueuedSide = (id: string) => void sendQueued(id, handleSendSide);
  const stopAndSendQueued = (id: string) => void sendQueued(id, handleInterruptSend);

  const handleRemoveQueued = async (id: string) => {
    const prev = queuedRef.current;
    const updated = prev.filter((m) => m.id !== id);
    queuedRef.current = updated;
    setQueuedMessages(updated);
    if (id.startsWith('pending-')) return;
    try {
      const res = await client.removeQueuedMessage(sessionId, id);
      queuedRef.current = res.queue;
      setQueuedMessages(res.queue);
    } catch (err) {
      queuedRef.current = prev;
      setQueuedMessages(prev);
      setErrorBanner((err as Error).message || 'Failed to remove queued message');
    }
  };

  const handleStop = async () => {
    try {
      await client.cancelTurn(sessionId);
    } catch (err) {
      setErrorBanner((err as Error).message || 'Failed to cancel turn');
    }
  };

  const [settingsRequest, setSettingsRequest] = useState<{
    sheet: 'models' | 'options';
    seq: number;
  } | null>(null);
  const requestSheet = (sheet: 'models' | 'options') =>
    setSettingsRequest((prev) => ({ sheet, seq: (prev?.seq ?? 0) + 1 }));
  const lastCheckpoint = checkpointsRef.current[checkpointsRef.current.length - 1];
  const availableSlash: TillrAction[] = [
    // Settings are locked while a turn runs, like the model chip.
    ...(running ? [] : (['model', 'options', 'extensions'] as const)),
    'help',
    'queue',
    'new',
    'new-in',
    'chats',
    ...(hasHandoffRow ? (['sub'] as const) : []),
    ...(showHandoffItem ? (['handoff'] as const) : []),
    ...(onHandoffCompleted ? (['handoff-note'] as const) : []),
    ...(messages.length > 0 ? (['copy'] as const) : []),
    ...(running ? (['cancel'] as const) : []),
    ...(hasChatQuota(agent, quota) ? (['quota'] as const) : []),
    ...(onOpenSettings ? (['settings', 'system'] as const) : []),
    ...(interrupted && !running ? (['resume'] as const) : []),
    ...(lastCheckpoint && !running ? (['rewind'] as const) : []),
  ];

  const handleSlashSelect = (entry: SlashEntry) => {
    if (entry.kind === 'agent') {
      handleSelectCommand(entry.command, entry.mode);
      return;
    }
    const actions: Record<TillrAction, () => void> = {
      sub: openQuickHandoff,
      help: () => setShowHelp(true),
      queue: () => setShowQueue(true),
      model: () => requestSheet('models'),
      options: () => requestSheet('options'),
      extensions: () => (onOpenSettings ? onOpenSettings('extensions') : requestSheet('options')),
      new: () => (onNewChat ? onNewChat() : onBack()),
      'new-in': () => (onNewChat ? onNewChat() : onBack()),
      chats: () => onOpenDrawer?.(),
      handoff: openHandoff,
      'handoff-note': openHandoff,
      copy: () => void copyChat(),
      cancel: () => void handleStop(),
      quota: () => setShowUsage(true),
      settings: () => onOpenSettings?.(),
      system: () => onOpenSettings?.(),
      resume: () => void handleResume(),
      rewind: () => lastCheckpoint && setRewindTarget(lastCheckpoint),
    };
    actions[entry.action]();
  };

  const handleSelectCommand = (command: string, mode: 'send' | 'insert') => {
    if (mode === 'send') {
      void handleSend(command);
      return;
    }
    setDraftInsert((prev) => ({ text: command, seq: (prev?.seq ?? 0) + 1 }));
  };

  const handleOpenLink = (href: string) => {
    if (href.trim().toLowerCase().startsWith('obsidian://')) {
      window.location.href = href;
      return;
    }
    if (isLocalMarkdownLink(href)) {
      const targetPath = resolveLocalMarkdownHref(href, cwd);
      if (!targetPath) {
        setErrorBanner('Cannot resolve relative Markdown link without an active project directory');
        return;
      }
      setErrorBanner(null);
      void client
        .openInObsidian(targetPath, projectName)
        .then((res) => {
          window.location.href = res.uri;
        })
        .catch((err) => {
          setErrorBanner((err as Error).message || 'Failed to open file in Obsidian');
        });
    }
  };

  return (
    <div className="h-full flex flex-col bg-base safe-top">
      <header className="relative z-20 flex items-center gap-2.5 px-3 py-3 border-b border-default bg-surface/90 backdrop-blur-md">
        {onOpenDrawer ? (
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open chats"
            className="relative shrink-0 rounded-full active:scale-95 transition-transform"
          >
            <TillrWordmark className="text-muted text-[2.25rem]" />
            {unreadCount > 0 && (
              <span
                aria-label={`${unreadCount} unread chats`}
                className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-accent ring-2 ring-(--background-color-surface)"
              />
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back"
            className="w-10 h-10 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              aria-label={agent}
              title={agentMeta(agent).label}
              className={`inline-flex items-center justify-center shrink-0 ${agentMeta(agent).text}`}
            >
              <AgentIcon agent={agent} className="w-4 h-4" />
            </span>
            <span className="text-xs text-muted truncate min-w-0">{projectName}</span>
            {worktree && <WorktreeBadge />}
            {worktreeBranch && !worktree && (
              <span className="text-[10px] text-success truncate">{worktreeBranch}</span>
            )}
          </div>
          <h2 className="text-sm font-medium text-primary truncate mt-0.5">{title}</h2>
        </div>
        <button
          type="button"
          onClick={() => setShowMenu(true)}
          aria-label="More options"
          aria-haspopup="dialog"
          aria-expanded={showMenu}
          className="relative w-10 h-10 flex items-center justify-center rounded-full text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all shrink-0"
        >
          <MoreVertical className="w-5 h-5" />
          {copiedChat && (
            <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-success" />
          )}
        </button>
        <span
          title={streamStatus}
          className={`w-2.5 h-2.5 rounded-full shrink-0 mr-1 ${
            streamStatus === 'connected'
              ? 'bg-success'
              : streamStatus === 'reconnecting'
                ? 'bg-warning animate-pulse'
                : 'bg-(--text-color-dim)'
          }`}
        />
      </header>

      {streamStatus === 'reconnecting' && (
        <div className="mx-3 mt-2 flex items-center justify-center gap-2 rounded-box bg-surface text-body text-xs py-1.5 px-3.5 border border-default [&>svg]:text-warning">
          <WifiOff className="w-3.5 h-3.5" />
          Reconnecting to PC over Tailscale...
        </div>
      )}

      {errorBanner && (
        <div className="mx-3 mt-2 rounded-box bg-surface text-body text-xs py-2 px-4 border border-default dot before:bg-danger">
          {errorBanner}
          {retryAsQuick && (
            <button
              type="button"
              onClick={() =>
                openHandoffSheet({
                  agent: retryAsQuick.agent,
                  model: retryAsQuick.model,
                  nextRequest: retryAsQuick.nextRequest,
                  mode: 'quick',
                })
              }
              className="mt-2 block rounded-full border border-default px-3 py-1.5 text-xs font-medium text-body hover:bg-elevated active:scale-95 transition-all"
            >
              Use quick carry-over
            </button>
          )}
        </div>
      )}

      <div
        ref={listRef}
        data-verification-phase={liveVerification?.phase}
        tabIndex={-1}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 py-4 space-y-5 outline-none"
      >
        {messages.length === 0 && approvalSummaries.length === 0 && verifications.length === 0 && delegations.length === 0 && sides.entries.length === 0 && Object.keys(rewindNotices).length === 0 && !running ? (
          <div className="text-center py-16 text-dim text-sm">
            Send a prompt to start working with <span className="text-body">{agent}</span> in{' '}
            <span className="text-body">{projectName}</span>.
          </div>
        ) : (
          <>
            {approvalSummaries
              .filter((summary) => summary.afterMessageCount === 0)
              .map((summary) => <ApprovalSummaryRow key={summary.requestId} summary={summary} />)}
            {verifications
                  .filter((entry) => entry.afterMessageCount === 0)
                  .map((entry) => <VerificationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} />)}
            {delegations
              .filter((entry) => entry.afterMessageCount === 0)
              .map((entry) => <DelegationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onDiscarded={(id) => setDelegations((previous) => markDelegationDiscarded(previous, id))} />)}
            {sides.entries
              .filter((entry) => entry.afterMessageCount === 0)
              .map((entry: SideEntry) => <SideAgentCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onOpenLink={handleOpenLink} onDiscarded={(id) => setSides((previous) => markSideDiscarded(previous, id))} onToggle={(id, toggled) => setSides((previous) => toggleSide(previous, id, toggled))} />)}
            {messages.map((msg, index) => (
              <Fragment key={msg.id}>
                <MessageBubble
                  message={msg}
                  onSelectOption={
                    index === messages.length - 1 && !running && queuedMessages.length === 0 && pendingQuestions.length === 0
                      ? handleSend
                      : undefined
                  }
                  onOpenLink={handleOpenLink}
                  delegations={delegations}
                  childToolsByParent={childToolsByParent}
                  subagents={subagents}
                  checkpoint={messageCheckpoints[msg.id]}
                  rewindDisabled={running || rewinding}
                  onRewind={(checkpoint) => {
                    setRewindTarget(checkpoint);
                    setRewindError(null);
                  }}
                />
                {approvalSummaries
                  .filter((summary) => summary.afterMessageCount === index + 1)
                  .map((summary) => <ApprovalSummaryRow key={summary.requestId} summary={summary} />)}
                {verifications
                  .filter((entry) => entry.afterMessageCount === index + 1)
                  .map((entry) => <VerificationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} />)}
                {delegations
                  .filter((entry) => entry.afterMessageCount === index + 1)
                  .map((entry) => <DelegationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onDiscarded={(id) => setDelegations((previous) => markDelegationDiscarded(previous, id))} />)}
                {sides.entries
                  .filter((entry) => entry.afterMessageCount === index + 1)
                  .map((entry: SideEntry) => <SideAgentCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onOpenLink={handleOpenLink} onDiscarded={(id) => setSides((previous) => markSideDiscarded(previous, id))} onToggle={(id, toggled) => setSides((previous) => toggleSide(previous, id, toggled))} />)}
              </Fragment>
            ))}
            {Object.entries(rewindNotices).map(([seq, notice]) => (
              <div
                key={`rewound-${seq}`}
                role="status"
                className="mx-auto w-fit rounded-full border border-default bg-accent-soft px-3 py-1.5 text-xs text-muted"
              >
                {notice.conversationRewound ? '' : 'Files only · '}
                ↺ Rewound to turn {seq} · {notice.restoredFiles.length} {notice.restoredFiles.length === 1 ? 'file' : 'files'} restored
              </div>
            ))}
            {approvalSummaries
              .filter((summary) => summary.afterMessageCount > messages.length)
              .map((summary) => <ApprovalSummaryRow key={summary.requestId} summary={summary} />)}
            {verifications
                  .filter((entry) => entry.afterMessageCount > messages.length)
                  .map((entry) => <VerificationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} />)}
            {delegations
              .filter((entry) => entry.afterMessageCount > messages.length)
              .map((entry) => <DelegationCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onDiscarded={(id) => setDelegations((previous) => markDelegationDiscarded(previous, id))} />)}
            {sides.entries
              .filter((entry) => entry.afterMessageCount > messages.length)
              .map((entry: SideEntry) => <SideAgentCard key={entry.id} entry={entry} sessionId={sessionId} client={client} onOpenLink={handleOpenLink} onDiscarded={(id) => setSides((previous) => markSideDiscarded(previous, id))} onToggle={(id, toggled) => setSides((previous) => toggleSide(previous, id, toggled))} />)}
            {showThinkingPill && (
              <div className="inline-flex items-center gap-2.5 px-3.5 py-2 rounded-full bg-surface border border-default text-xs text-body">
                <Loader2 data-testid="thinking-spinner" aria-hidden="true" className="w-[13px] h-[13px] text-body animate-spin shrink-0" />
                <span>Thinking…</span>
              </div>
            )}
          </>
        )}
      </div>

      {rewindTarget && (
        <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/70 p-3" onClick={() => {
          if (!rewinding) setRewindTarget(null);
        }}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="rewind-title"
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-md rounded-card border border-default bg-surface p-5 shadow-2xl"
          >
            <h2 id="rewind-title" className="text-base font-semibold text-primary">Rewind to this turn?</h2>
            <p className="mt-3 text-xs text-muted">Files to restore</p>
            {rewindTarget.filesChanged?.length ? (
              <ul className="mt-1 max-h-32 overflow-y-auto rounded-box bg-base px-3 py-2 text-xs text-body">
                {rewindTarget.filesChanged.map((file) => <li key={file} className="break-all">{file}</li>)}
              </ul>
            ) : (
              <p className="mt-1 text-xs text-dim">No changed files reported.</p>
            )}
            <p className="mt-3 text-xs text-body">
              {agent === 'claude' ? 'Conversation: rewound too' : 'Files only — the conversation continues'}
            </p>
            <p className="mt-1 text-xs text-dim">A safety snapshot is taken first.</p>
            {rewindError && <p role="alert" className="mt-3 text-xs text-body dot before:bg-warning">{rewindError}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setRewindTarget(null)} disabled={rewinding} className="rounded-full px-3 py-2 text-xs text-body hover:bg-elevated disabled:opacity-50">Cancel</button>
              <button type="button" onClick={() => void confirmRewind()} disabled={running || rewinding} className="rounded-full bg-accent px-4 py-2 text-xs font-semibold text-on-accent disabled:opacity-50">
                {rewinding ? 'Rewinding…' : 'Rewind'}
              </button>
            </div>
          </section>
        </div>
      )}

      {handoffSuggestion && onHandoffCompleted && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-center gap-3 rounded-box bg-surface border border-default px-3.5 py-2.5"
        >
          <span className="flex-1 text-xs text-body dot before:bg-warning">
            {handoffSuggestionText(handoffSuggestion.reason, handoffSuggestion.contextPct)}
          </span>
          <button
            type="button"
            onClick={openHandoff}
            disabled={handoffBusy}
            className="shrink-0 rounded-full bg-accent text-on-accent text-xs font-medium px-3 py-1.5 active:scale-95 disabled:opacity-60 transition-all"
          >
            Continue in new chat
          </button>
          <button
            type="button"
            onClick={() => setHandoffSuggestion(null)}
            className="shrink-0 rounded-full border border-default text-body text-xs font-medium px-3 py-1.5 active:scale-95 transition-all"
          >
            Dismiss
          </button>
        </div>
      )}

      {continuedInfo && onHandoffCompleted && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-center gap-3 rounded-box bg-surface border border-default px-3.5 py-2.5"
        >
          <span className="flex-1 text-xs text-body dot before:bg-success">Continued in a new chat</span>
          <button
            type="button"
            onClick={() => onHandoffCompleted(continuedInfo)}
            className="shrink-0 rounded-full bg-accent text-on-accent text-xs font-medium px-3 py-1.5 active:scale-95 transition-all"
          >
            Open
          </button>
          <button
            type="button"
            onClick={() => setContinuedInfo(null)}
            className="shrink-0 text-xs text-muted hover:text-primary"
          >
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-center gap-3 rounded-box bg-surface border border-default px-3.5 py-2.5"
        >
          <span className="flex-1 text-xs text-body dot before:bg-success break-all">{notice}</span>
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              onInitialNoticeDismissed?.();
            }}
            className="shrink-0 text-xs text-muted hover:text-primary"
          >
            Dismiss
          </button>
        </div>
      )}

      {showLimitBanner && (
        <div className="mx-3 mb-2 flex items-center gap-3 rounded-box bg-surface border border-default px-3.5 py-2.5">
          <span className="flex-1 text-xs text-body dot before:bg-warning">
            {agent} seems to be out of credits. Continue this chat with another subscription?
          </span>
          <button
            type="button"
            onClick={openQuickHandoff}
            disabled={handoffBusy}
            className="shrink-0 rounded-full bg-accent text-on-accent text-xs font-medium px-3 py-1.5 active:scale-95 disabled:opacity-60 transition-all"
          >
            Continue with another subscription
          </button>
        </div>
      )}

      {sideNotice && (
        <div role="status" className="mx-3 mb-2 rounded-box bg-surface border border-default px-3.5 py-2 text-xs text-body dot before:bg-warning break-words">
          {sideNotice}
        </div>
      )}

      {pendingApprovals[0] && (
        <ApprovalCard
          key={pendingApprovals[0].requestId}
          request={pendingApprovals[0]}
          position={1}
          total={pendingApprovals.length}
          onResolve={(requestId, body: ResolveMcpRequestBody) =>
            client.resolveMcpRequest(sessionId, requestId, body)
          }
          onNotFound={closeApproval}
        />
      )}

      {pendingQuestions[0] && (
        <QuestionCard
          key={pendingQuestions[0].requestId}
          request={pendingQuestions[0]}
          onResolve={(requestId, body: ResolveMcpRequestBody) =>
            client.resolveMcpRequest(sessionId, requestId, body)
          }
          onNotFound={closeQuestion}
        />
      )}

      {interrupted && !running && (
        <InterruptedNotice interruption={interrupted} busy={resuming} onResume={handleResume} />
      )}

      {subagents.length > 0 && (
        <div className="px-3 pb-2">
          <SubagentsPanel
            subagents={subagents}
            onCancelDelegation={
              typeof client.cancelDelegation === 'function'
                ? (delegationId) => {
                    void client.cancelDelegation(sessionId, delegationId).catch((err) => {
                      setErrorBanner((err as Error).message || 'Failed to cancel delegation');
                    });
                  }
                : undefined
            }
          />
        </div>
      )}

      <BrowserBar browser={browser} />

      <Composer
        voiceApi={client}
        running={running}
        queuedMessages={queuedMessages}
        draftInsert={draftInsert}
        initialDraft={initialDraft}
        onDraftChange={(d) => {
          draftRef.current = d;
        }}
        getSlashEntries={(q) => filterSlashCommands(agent, q, availableSlash)}
        onSlashSelect={handleSlashSelect}
        onSend={handleSend}
        onInterruptSend={handleInterruptSend}
        onSendSide={handleSendSide}
        onQueuedSendSide={sendQueuedSide}
        onQueuedInterruptSend={stopAndSendQueued}
        restoreDraft={restoreDraft}
        onRemoveQueued={handleRemoveQueued}
        onStop={handleStop}
        onSchedule={
          onScheduleFollowUp
            ? (draft) =>
                onScheduleFollowUp(draft, {
                  bucket: quotaBucketForAgent(agent, currentModel),
                })
            : undefined
        }
        quotaDepletedAction={(() => {
          if (!onScheduleFollowUp) return null;
          const depleted = getDepletedQuota(agent, quota, currentModel);
          if (!depleted) return null;
          return {
            label: depleted.label,
            onClick: (draft: string) =>
              onScheduleFollowUp(draft, { quotaReset: true, bucket: depleted.bucket }),
          };
        })()}
        footer={
          <ChatSettingsBar
            client={client}
            sessionId={sessionId}
            browser={typeof client.getSessionBrowser === 'function' ? browser : undefined}
            agent={agent}
            projectName={projectName}
            worktree={worktree}
            initialModel={initialModel}
            onModelChange={setCurrentModel}
            initialChrome={initialChrome}
            initialEffort={initialEffort}
            initialEffortPending={initialEffortPending}
            liveSettings={liveSettings}
            initialDisableSkills={initialDisableSkills}
            initialSafeMode={initialSafeMode}
            initialEnabledMcps={initialEnabledMcps}
            initialBillingMode={initialBillingMode}
            initialSupervisor={initialSupervisor}
            projectPath={projectCwd ?? cwd}
            liveVerification={liveVerification}
            disabled={running}
            onError={setErrorBanner}
            openRequest={settingsRequest}
            onChangeSubscription={hasHandoffRow ? openQuickHandoff : undefined}
          />
        }
      />

      <SlashHelpSheet open={showHelp} onClose={() => setShowHelp(false)} />

      <BottomSheet
        open={showQueue}
        onClose={() => setShowQueue(false)}
        title="Queued messages"
      >
        {queuedMessages.length === 0 ? (
          <div className="text-sm text-dim">No queued messages.</div>
        ) : (
          <div className="space-y-2">
            {queuedMessages.map((q, idx) => (
              <div key={q.id} className="space-y-1 text-sm text-body">
                <p className="truncate">
                  {idx + 1}. {q.text || `[${q.images?.length ?? 0} image(s)]`}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    disabled={q.id.startsWith('pending-')}
                    onClick={() => {
                      setShowQueue(false);
                      sendQueuedSide(q.id);
                    }}
                    className={BUTTON}
                  >
                    Send now
                  </button>
                  <button
                    type="button"
                    disabled={q.id.startsWith('pending-')}
                    onClick={() => {
                      setShowQueue(false);
                      stopAndSendQueued(q.id);
                    }}
                    className={BUTTON}
                  >
                    Stop & send
                  </button>
                  <button
                    type="button"
                    aria-label="Remove queued message"
                    onClick={() => void handleRemoveQueued(q.id)}
                    className="px-2 text-xs text-dim hover:text-danger"
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </BottomSheet>

      <BottomSheet open={showMenu} onClose={() => setShowMenu(false)} title="Chat options">
        <div className="-mx-5 -my-4">
          {hasChatQuota(agent, quota) && (
            <button type="button" onClick={fromMenu(() => setShowUsage(true))} className={menuRowClass}>
              <ChatQuotaSummary agent={agent} data={quota} />
            </button>
          )}
          {showHandoffItem && (
            <button
              type="button"
              onClick={fromMenu(openHandoff)}
              disabled={handoffBusy}
              title="Continue this chat in a new one"
              className={menuRowClass}
            >
              <ArrowRightLeft className="w-5 h-5 text-muted shrink-0" />
              <span>Handoff…</span>
            </button>
          )}
          {onNewChatHere && (
            <button
              type="button"
              onClick={fromMenu(() => void startNewChatHere())}
              disabled={startingHere}
              title={`New chat in ${projectName}`}
              className={menuRowClass}
            >
              <Plus className="w-5 h-5 text-muted shrink-0" />
              <span>New chat here</span>
            </button>
          )}
          {(hasChatQuota(agent, quota) || showHandoffItem || onNewChatHere) && (
            <div role="separator" className="my-1 border-t border-default" />
          )}
          {messages.length > 0 && (
            <button type="button" onClick={() => void copyChat()} className={menuRowClass}>
              {copiedChat ? (
                <Check className="w-5 h-5 text-success shrink-0" />
              ) : (
                <Copy className="w-5 h-5 text-muted shrink-0" />
              )}
              <span className={copiedChat ? 'text-success' : ''}>
                {copiedChat ? 'Copied' : 'Copy chat'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={fromMenu(() => requestSheet('options'))}
            disabled={running}
            className={menuRowClass}
          >
            <SlidersHorizontal className="w-5 h-5 text-muted shrink-0" />
            <span>Options</span>
          </button>
          {cwd && (
            <button type="button" onClick={fromMenu(() => setShowTerminal(true))} className={menuRowClass}>
              <Terminal className="w-5 h-5 text-muted shrink-0" />
              <span>Terminal</span>
            </button>
          )}
          {worktree && (
            <dl className="px-5 py-3 space-y-2 text-xs">
              {[
                ['Project', projectCwd],
                ['Worktree', cwd],
                ['Branch', worktreeBranch],
              ].map(
                ([label, value]) =>
                  value && (
                    <div key={label}>
                      <dt className="text-dim">{label}</dt>
                      <dd className="font-mono text-body break-all">{value}</dd>
                    </div>
                  ),
              )}
            </dl>
          )}
        </div>
      </BottomSheet>

      {hasChatQuota(agent, quota) && (
        <QuotaDetailsSheet
          open={showUsage}
          onClose={() => setShowUsage(false)}
          agent={agent}
          data={quota}
        />
      )}

      {handoffSeed && (
        <HandoffSheet
          key={handoffSeed.seq}
          open={handoffOpen}
          onClose={() => {
            if (!handoffBusy) setHandoffOpen(false);
          }}
          initial={handoffSeed.initial}
          summaryAvailable={Boolean(onHandoffCompleted)}
          quickAvailable={handoffSeed.context !== ''}
          busy={handoffBusy}
          onConfirm={confirmHandoff}
          onListModels={listHandoffModels}
          currentAgent={agent}
          currentModel={currentModel}
        />
      )}

      {showTerminal && cwd && (
        <QuickTerminalSheet
          client={client}
          cwd={cwd}
          projectName={projectName}
          onClose={() => setShowTerminal(false)}
        />
      )}
    </div>
  );
}
