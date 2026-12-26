import type { AgentType, ChatMessage, SequencedEvent, SessionBrowserStatus, StreamEventPayload, ToolCallBlock } from '@tillr/shared';

export type ApprovalRequest = Extract<StreamEventPayload, { type: 'approval_requested' }>;
export type QuestionRequest = Extract<StreamEventPayload, { type: 'user_question' }>;

export interface ChatState {
  messages: ChatMessage[];
  running: boolean;
  /** Highest stream seq applied; older events are replays and are ignored. */
  lastSeq: number;
  /** Seq of the user_message replayed when a chat is reopened mid-turn. */
  resumeUserSeq: number;
  /** The last assistant message still takes deltas. */
  assistantOpen: boolean;
  approvals: ApprovalRequest[];
  questions: QuestionRequest[];
  closedRequests: string[];
  options: { label: string; value: string }[];
  conversationId?: string;
  error?: string;
  interrupted?: boolean;
  handoff?: { sessionId: string; agent: AgentType };
  /** Latest `browser_status` of the stream. */
  browser?: SessionBrowserStatus;
}

export const initialChatState: ChatState = {
  messages: [],
  running: false,
  lastSeq: 0,
  resumeUserSeq: 1,
  assistantOpen: false,
  approvals: [],
  questions: [],
  closedRequests: [],
  options: [],
};

export type ChatAction =
  | {
      type: 'reset';
      history?: ChatMessage[];
      /** Canonical log events, used when the agent has no transcript to read. */
      log?: StreamEventPayload[];
      resumeFromSeq?: number;
      conversationId?: string;
      running?: boolean;
    }
  | { type: 'event'; event: SequencedEvent }
  | { type: 'request_closed'; requestId: string }
  | { type: 'failed'; message: string };

const settle = (messages: ChatMessage[], status: 'done' | 'error'): ChatMessage[] =>
  messages.map((message) =>
    message.toolCalls?.some((t) => t.status === 'running')
      ? { ...message, toolCalls: message.toolCalls.map((t) => (t.status === 'running' ? { ...t, status } : t)) }
      : message,
  );

/** Applies `change` to the open assistant message, starting one when there is none. */
function withAssistant(state: ChatState, seq: number, change: (m: ChatMessage) => ChatMessage): ChatState {
  const last = state.messages[state.messages.length - 1];
  const reuse = state.assistantOpen && last?.role === 'assistant';
  const target: ChatMessage = reuse
    ? last
    : { id: `assistant-${seq}`, role: 'assistant', text: '', createdAt: '' };
  const rest = reuse ? state.messages.slice(0, -1) : state.messages;
  return { ...state, assistantOpen: true, messages: [...rest, change(target)] };
}

function appendText(message: ChatMessage, text: string): ChatMessage {
  const parts = message.parts ?? (message.text ? [{ type: 'text' as const, text: message.text }] : []);
  const tail = parts[parts.length - 1];
  return {
    ...message,
    text: message.text + text,
    parts:
      tail?.type === 'text'
        ? [...parts.slice(0, -1), { type: 'text', text: tail.text + text }]
        : [...parts, { type: 'text', text }],
  };
}

function addTool(message: ChatMessage, tool: ToolCallBlock): ChatMessage {
  const tools = message.toolCalls ?? [];
  if (tools.some((t) => t.id === tool.id)) {
    return { ...message, toolCalls: tools.map((t) => (t.id === tool.id ? { ...t, ...tool } : t)) };
  }
  const parts = message.parts ?? (message.text ? [{ type: 'text' as const, text: message.text }] : []);
  return { ...message, toolCalls: [...tools, tool], parts: [...parts, { type: 'tool', toolId: tool.id }] };
}

function addUserMessage(
  state: ChatState,
  seq: number,
  ev: Extract<StreamEventPayload, { type: 'user_message' }>,
): ChatState {
  let messages = state.messages;
  if (seq === state.resumeUserSeq) {
    // Reopened mid-turn: the transcript already holds this turn in part, and the replay replaces it.
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role !== 'user') continue;
      if (messages[i].text.trim() === ev.text.trim()) messages = messages.slice(0, i);
      break;
    }
  }
  return {
    ...state,
    messages: [...messages, { id: `user-${seq}`, role: 'user', text: ev.text, images: ev.images, createdAt: '' }],
    assistantOpen: false,
    options: [],
    error: undefined,
    interrupted: false,
  };
}

function applyEvent(state: ChatState, seq: number, ev: StreamEventPayload): ChatState {
  switch (ev.type) {
    case 'session_started':
      return ev.conversationId ? { ...state, conversationId: ev.conversationId } : state;
    case 'user_message':
      return addUserMessage(state, seq, ev);
    case 'text_delta':
      return withAssistant(state, seq, (m) => appendText(m, ev.text));
    case 'thinking_delta':
      return withAssistant(state, seq, (m) => ({ ...m, thinking: (m.thinking ?? '') + ev.text }));
    case 'tool_use':
      return withAssistant(state, seq, (m) =>
        addTool(m, { id: ev.id, name: ev.name, input: ev.input, status: 'running' }),
      );
    case 'tool_result':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.toolCalls?.some((t) => t.id === ev.id)
            ? {
                ...m,
                toolCalls: m.toolCalls.map((t) =>
                  t.id === ev.id ? { ...t, output: ev.output, status: ev.isError ? 'error' : 'done' } : t,
                ),
              }
            : m,
        ),
      };
    case 'question_options':
      return { ...state, options: ev.options };
    case 'status_change':
      return ev.status === 'running'
        ? { ...state, running: true, error: undefined, interrupted: false }
        : { ...state, running: false, messages: settle(state.messages, 'done') };
    case 'turn_complete':
      return {
        ...state,
        running: false,
        assistantOpen: false,
        approvals: [],
        questions: [],
        conversationId: ev.conversationId ?? state.conversationId,
        messages: settle(state.messages, 'done'),
      };
    case 'turn_interrupted':
      return { ...state, running: false, interrupted: true, approvals: [], questions: [] };
    case 'error':
      return { ...state, running: false, error: ev.message, messages: settle(state.messages, 'error') };
    case 'approval_requested':
      return state.closedRequests.includes(ev.requestId) || state.approvals.some((a) => a.requestId === ev.requestId)
        ? state
        : { ...state, approvals: [...state.approvals, ev] };
    case 'user_question':
      return state.closedRequests.includes(ev.requestId) || state.questions.some((q) => q.requestId === ev.requestId)
        ? state
        : { ...state, questions: [...state.questions, ev] };
    case 'mcp_request_resolved':
      return closeRequest(state, ev.requestId);
    case 'browser_status':
      return { ...state, browser: ev.browser };
    case 'handoff_completed':
      return { ...state, handoff: { sessionId: ev.newSessionId, agent: ev.agent } };
    default:
      return state;
  }
}

function closeRequest(state: ChatState, requestId: string): ChatState {
  return {
    ...state,
    approvals: state.approvals.filter((a) => a.requestId !== requestId),
    questions: state.questions.filter((q) => q.requestId !== requestId),
    closedRequests: [...state.closedRequests, requestId],
  };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'reset': {
      let next: ChatState = { ...initialChatState, messages: action.history ?? [], resumeUserSeq: -1 };
      (action.log ?? []).forEach((ev, i) => {
        next = applyEvent(next, -(i + 2), ev);
      });
      const resumeFromSeq = action.resumeFromSeq ?? 0;
      // Anything still pending or running is replayed by the live stream.
      return {
        ...next,
        lastSeq: resumeFromSeq,
        resumeUserSeq: resumeFromSeq + 1,
        running: action.running ?? false,
        assistantOpen: false,
        approvals: [],
        questions: [],
        closedRequests: [],
        options: [],
        error: undefined,
        handoff: undefined,
        conversationId: action.conversationId ?? next.conversationId,
      };
    }
    case 'event': {
      const { seq, event } = action.event;
      if (seq <= state.lastSeq) return state;
      return { ...applyEvent(state, seq, event), lastSeq: seq };
    }
    case 'request_closed':
      return closeRequest(state, action.requestId);
    case 'failed':
      return { ...state, error: action.message };
  }
}
