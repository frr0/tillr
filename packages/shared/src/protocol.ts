import type { SessionBrowserStatus } from './browser.js';

export type AgentType = 'agy' | 'claude' | 'opencode' | 'codex' | 'copilot' | 'kimi' | 'grok' | 'mistral' | 'native';

/**
 * How the native agent loop is paid for: `api-key` = OpenAI-compatible API with the user's own key,
 * `local` = a local endpoint (Ollama/vLLM) with no key. CLI OAuth tokens are never used.
 */
export type NativeBillingMode = 'api-key' | 'local';

export const NATIVE_BILLING_MODES: readonly NativeBillingMode[] = ['api-key', 'local'];

/** Effective native agent settings. Never carries the API key. */
export interface NativeConfigInfo {
  billingMode: NativeBillingMode;
  baseUrl?: string;
  model?: string;
  localBaseUrl?: string;
  localModel?: string;
}

/** Partial update; `null` clears an optional field back to its default. */
export interface UpdateNativeConfigRequest {
  billingMode?: NativeBillingMode;
  baseUrl?: string | null;
  model?: string | null;
  localBaseUrl?: string | null;
  localModel?: string | null;
}

export type ProviderKeySource = 'config' | 'env' | 'none';

/** Result of asking the official CLI whether it has a saved login. */
export type CliLoginStatus = 'logged-in' | 'logged-out' | 'unknown';

export interface ProviderKeyInfo {
  agent: AgentType;
  envVar: string;
  configured: boolean;
  source: ProviderKeySource;
  maskedKey?: string;
  /** CLI login state, checked through the CLI itself (never by reading credential files). */
  cliLogin?: CliLoginStatus;
}

export interface ProviderKeysResponse {
  keys: ProviderKeyInfo[];
}

export interface SetProviderKeyRequest {
  apiKey: string | null;
}

export type ClaudePermissionMode = 'auto' | 'bypassPermissions' | 'plan';

/** Id of the tillr Chrome extension, fixed by the `key` in its manifest. */
export const CHROME_EXTENSION_ID = 'nfnfamlbkpgolopjanjicdnmebfhcmij';

/** Agents that can ask the user for approval before an action; the others can only be run read-only. */
export const APPROVAL_CAPABLE_AGENTS: readonly AgentType[] = ['claude', 'native'];

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ExtensionItem {
  id: string;
  name: string;
  enabled: boolean;
  summary?: string;
  /** True for tillr-managed MCP servers (configured in tillr, not in the engine's own config). */
  managed?: boolean;
  /** Where the item comes from; absent on older daemons. */
  source?: ExtensionSource;
  /** Human-readable origin, e.g. the config file or skills directory. */
  origin?: string;
  /** Listed but not used by new chats, e.g. native MCPs while tillr-managed MCPs are active. */
  inactive?: boolean;
  /** Why the item is inactive. */
  inactiveReason?: string;
  /** False when the item cannot be toggled from tillr (e.g. managed MCPs: edit or delete instead). */
  toggleable?: boolean;
  /**
   * Shared with the other engines (a common tillr MCP server or a skill from the shared folder); toggled
   * for every engine through `POST /api/extensions/shared/toggle`. Absent means engine-only.
   */
  shared?: boolean;
}

/** State of a shared item on one engine. */
export interface SharedExtensionEngineState {
  /** Used by new chats of this engine. */
  active: boolean;
  /** Why it is not active, or why turning it off has no effect on this engine. */
  reason?: string;
}

/** An item available to every engine. */
export interface SharedExtensionItem {
  kind: 'mcp' | 'skill';
  id: string;
  name: string;
  summary?: string;
  /** Global switch, for every engine. */
  enabled: boolean;
  origin?: string;
  engines: Record<AgentType, SharedExtensionEngineState>;
}

/** The tillr Chrome extension, as seen by the daemon. */
export interface BrowserExtensionStatus {
  /** Chrome is connected to the daemon right now. */
  connected: boolean;
}

/** `GET /api/extensions/shared` */
export interface SharedExtensionsResponse {
  items: SharedExtensionItem[];
  browser: BrowserExtensionStatus;
}

/** `POST /api/extensions/shared/toggle`; answers with the updated `SharedExtensionsResponse`. */
export interface ToggleSharedExtensionRequest {
  kind: 'mcp' | 'skill';
  id: string;
  enabled: boolean;
}

/** `POST /api/skills`: creates a skill in the shared folder; answers with `SharedExtensionsResponse`. */
export interface CreateSharedSkillRequest {
  /** Folder and skill name: lowercase letters, digits and single hyphens, at most 64 characters. */
  name: string;
  description: string;
  /** Markdown body of SKILL.md. */
  instructions: string;
}

export type BrowseKind = 'skill' | 'mcp';

/** One entry of a public catalog. Every text field is untrusted third-party content. */
export interface BrowseItem {
  /** Opaque and stable across refreshes; pass it back to the preview call. */
  id: string;
  name: string;
  summary?: string;
  /** Section of the catalog it is listed under. */
  category?: string;
  /** https page to open in a browser. */
  url: string;
  /** `owner/repo`, when it is hosted on GitHub. */
  repo?: string;
  /** False: tillr cannot install it, so clients offer "Open repo" instead of "Install". */
  installable: boolean;
  /** A shared item with the same name already exists. */
  installed: boolean;
}

/** `GET /api/browse/:kind?q=&offset=&limit=`; `limit` defaults to 50, at most 100. */
export interface BrowseResponse {
  items: BrowseItem[];
  /** Matches before paging. */
  total: number;
  source: { name: string; url: string };
  /** When the catalog was downloaded (epoch ms). */
  fetchedAt: number;
  /** The last refresh failed and this is the previous copy. */
  stale?: boolean;
}

export interface BrowsePreviewFile {
  path: string;
  size: number;
  executable?: boolean;
}

export interface BrowsePreviewVariable {
  name: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  /** MCP only: the user can type a value, sent back in `BrowseInstallRequest.values`. */
  editable?: boolean;
  default?: string;
  /** Allowed values, when the server restricts them. */
  choices?: string[];
}

/**
 * `POST /api/browse/:kind/preview` with `{ id }`: everything the user must see before confirming.
 * Nothing is written to the skills folder or the config until the install call.
 */
export interface BrowsePreview {
  /** Short-lived: installs exactly the content shown here. Absent when it cannot be installed. */
  previewId?: string;
  kind: BrowseKind;
  name: string;
  summary?: string;
  source: {
    /** https page of the exact content, pinned to `commit` when there is one. */
    url: string;
    repo?: string;
    commit?: string;
    path?: string;
  };
  /** Folder it is written to; absent for MCP servers. */
  destination?: string;
  /** Commands that would run by themselves once installed, or the URL a remote MCP server connects to. */
  commands: string[];
  files: BrowsePreviewFile[];
  /** Skills: environment variables mentioned in the files. MCP: the ones the server declares. */
  variables: BrowsePreviewVariable[];
  /** Things worth reading before confirming. */
  warnings: string[];
  /** Why it cannot be installed. */
  blocked?: string;
}

/** `POST /api/browse/:kind/install`; answers with the updated `SharedExtensionsResponse`. */
export interface BrowseInstallRequest {
  previewId: string;
  /** Values of the `editable` variables, by name. */
  values?: Record<string, string>;
  /** Must be true: set only after the user has seen the preview and explicitly agreed. */
  confirm: true;
}

export type ExtensionSource = 'tillr' | 'native' | 'plugin' | 'claude.ai';

export type ExtensionKind = 'mcp' | 'plugin' | 'skill';

export interface ExtensionsResponse {
  agent: AgentType;
  mcps: ExtensionItem[];
  plugins: ExtensionItem[];
  /** Skills; absent on older daemons. */
  skills?: ExtensionItem[];
  /** Per-chat choice the agent supports: single skills, only all or nothing (disableSkills), or none. */
  skillSelection?: 'each' | 'all' | 'none';
}

/**
 * Settings-level catalog for one engine (`GET /api/extensions/catalog?agent=`): tillr-managed and
 * native MCPs together, plugins and skills, each with its source. Toggles set the default for new chats.
 */
export type ExtensionsCatalog = Required<Pick<ExtensionsResponse, 'skills'>> &
  ExtensionsResponse & {
    /** tillr MCP servers replace all of this engine's own ones, including the claude.ai connectors. */
    replacesNativeMcps?: boolean;
  };

export interface ToggleExtensionRequest {
  agent: AgentType;
  kind: ExtensionKind;
  id: string;
  enabled: boolean;
}

export interface ProjectInfo {
  name: string;
  path: string;
  /** Set when the project is pinned in the pickers; omitted otherwise. */
  pinned?: boolean;
}

/** Body of `PUT /api/projects/pinned`; the response is the updated project list. */
export interface SetProjectPinnedRequest {
  path: string;
  pinned: boolean;
}

export interface ConversationSummary {
  id: string;
  agent: AgentType;
  title: string;
  cwd: string;
  /** Main project folder. Set only when `cwd` is a session worktree. */
  projectCwd?: string;
  updatedAt: string;
  running: boolean;
  /** Background subagents still working in this conversation. Omitted when there are none. */
  runningSubagents?: number;
  /** Background shell tasks still running, which may wake the chat later. Omitted when there are none. */
  backgroundTasks?: number;
  /** Started by automation (a subagent, an automated review, a headless probe), not by the user. Omitted otherwise. */
  automated?: boolean;
}

export type ActivityKind = 'subagent' | 'delegation' | 'background';

export interface ActivityToolSummary {
  id: string;
  name: string;
  summary?: string;
  status: 'running' | 'done' | 'error';
}

/** A subagent, delegated worker, or background task associated with a session. */
export interface SubagentInfo {
  id: string;
  name: string;
  status: 'running' | 'done' | 'error';
  kind?: ActivityKind;
  engine?: AgentType;
  toolUseId?: string;
  /** File a background command writes its output to. */
  outputFile?: string;
  /** Short description of the latest action, e.g. "Running cargo build". */
  activity?: string;
  toolCount?: number;
  recentTools?: ActivityToolSummary[];
  branch?: string;
  changedFiles?: string[];
  summary?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
}

/** A "Send now" message running in a parallel agent, next to the session's main turn. */
export interface SideAgentInfo {
  id: string;
  sessionId: string;
  agent: AgentType;
  text: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  /** Cumulative reply text, capped (the oldest part is dropped). */
  output: string;
  error?: string;
  isolated: boolean;
  branch?: string;
  worktreePath?: string;
  filesChanged?: number;
  /** Final reply reported to the main agent; absent when there is nothing to report. */
  reportSummary?: string;
}

export interface ToolCallBlock {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  status: 'running' | 'done' | 'error';
  parentToolUseId?: string;
}

export interface QuestionOption {
  label: string;
  value: string;
}

export interface ImageAttachment {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export type MessageSource = 'user' | 'supervisor' | 'handoff' | 'scheduler' | 'side_report';

export interface QueuedMessage {
  id: string;
  text: string;
  images?: ImageAttachment[];
  source?: MessageSource;
  createdAt: string;
}

export interface VerificationResult {
  command: string;
  exitCode: number;
  durationMs: number;
  outputTail: string;
}

export interface VerifyCheck {
  command: string;
  enabled: boolean;
}

export interface VerifySuggestion extends VerifyCheck {
  suggested: true;
}

export interface ProjectVerifySettings {
  path: string;
  checks: VerifyCheck[];
  defaultEnabled: boolean;
  suggestions: VerifySuggestion[];
}

export interface SessionSupervisorSettings {
  enabled: boolean;
  /** Retry budget in the range 1–10. Default: 3. */
  maxRetries: number;
  /** Stop when five-hour quota is below this percentage. Default: 15. */
  quotaThresholdPct: number;
}

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'tool'; toolId: string };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images?: ImageAttachment[];
  thinking?: string;
  toolCalls?: ToolCallBlock[];
  parts?: MessagePart[];
  questionOptions?: QuestionOption[];
  /** One-line usage summary of the turn that ended with this reply. */
  usage?: string;
  /** Prompt-side tokens of the last model call of that turn (current context size). */
  contextTokens?: number;
  /** Context window size of the model, when the agent reports it. */
  contextWindow?: number;
  /** Who sent a user message. 'supervisor' = automatic verification follow-up; 'scheduler' = scheduled job; 'side_report' = parallel agent results. */
  source?: MessageSource;
  createdAt: string;
}

/** A turn that stopped without finishing because the agent process died or the daemon restarted. */
export interface TurnInterruption {
  reason: 'process_exit' | 'daemon_restart';
  /** ISO timestamp. */
  at: string;
}

export type StreamEventPayload =
  | { type: 'session_started'; sessionId: string; conversationId?: string }
  | { type: 'user_message'; text: string; images?: ImageAttachment[]; source?: MessageSource }
  | {
      type: 'verification';
      phase: 'running' | 'passed' | 'failed' | 'gave_up' | 'skipped';
      attempt: number;
      maxRetries: number;
      reason?: string;
      results: VerificationResult[];
    }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown; parentToolUseId?: string }
  | { type: 'tool_result'; id: string; output: string; isError?: boolean; parentToolUseId?: string }
  | { type: 'question_options'; options: QuestionOption[] }
  | {
      type: 'turn_complete';
      conversationId?: string;
      costUsd?: number;
      usage?: string;
      contextTokens?: number;
      contextWindow?: number;
    }
  | { type: 'rewound'; seq: number; conversationRewound: boolean }
  /** tillr suggests continuing in a fresh session (context getting large, or the agent closed its task). */
  | { type: 'handoff_suggested'; reason: 'context' | 'agent'; contextPct?: number; contextTokens?: number; note?: string }
  | { type: 'handoff_completed'; newSessionId: string; notePath: string; agent: AgentType; model?: string }
  | { type: 'handoff_failed'; error: string }
  | { type: 'error'; message: string }
  | { type: 'status_change'; status: 'running' | 'idle' }
  /** The running turn ended without completing. Cleared by the next user_message. */
  | { type: 'turn_interrupted'; reason: TurnInterruption['reason']; at: string }
  | { type: 'queue_updated'; queue: QueuedMessage[] }
  /** Full list, replacing the previous one. An empty list clears it. */
  | { type: 'subagents_updated'; subagents: SubagentInfo[] }
  | { type: 'side_started'; side: SideAgentInfo }
  | { type: 'side_progress'; id: string; output: string }
  | { type: 'side_finished'; side: SideAgentInfo }
  /** Side reports the main agent received (or that a rewind dropped). Log bookkeeping: nothing to render. */
  | { type: 'side_reports_delivered'; ids: string[] }
  | { type: 'delegation_started'; delegationId: string; agent: 'claude' | 'codex' | 'agy'; task: string; branch: string; worktreePath: string; startedAt: string }
  | { type: 'delegation_progress'; delegationId: string; activity: string }
  | { type: 'delegation_finished'; delegationId: string; status: 'done' | 'failed' | 'cancelled'; summary?: string; error?: string; changedFiles: string[]; endedAt: string }
  /** Live only: never written to the harness log. */
  | { type: 'browser_status'; browser: SessionBrowserStatus }
  /**
   * Model or effort of the chat changed; absent means the default. `effortPending`: a running turn
   * still uses another effort. Live only: never logged.
   */
  | { type: 'session_settings'; model?: string; effort?: EffortLevel; effortPending: boolean }
  | { type: 'permission_decided'; tool: string; effect: 'allow' | 'ask' | 'deny'; reason: string; source: 'policy' | 'user' | 'fallback' }
  /** The agent asked tillr (via the `helm` MCP server) for approval before an action. */
  | {
      type: 'approval_requested';
      requestId: string;
      action: string;
      details?: string;
      /** Tool under approval, when the request comes from the permission engine. */
      tool?: string;
      /** True when the user may grant this tool for the rest of the session. */
      sessionGrantable?: boolean;
      /** Short, human-readable preview of the tool input (command, file path, URL, query). */
      preview?: string;
    }
  /** The agent asked the user a question via the `helm` MCP server. */
  | {
      type: 'user_question';
      requestId: string;
      question: string;
      options?: string[];
      multiSelect?: boolean;
      questionIndex?: number;
      questionTotal?: number;
    }
  /** An approval/question request ended. `answer` is set for 'answered', `reason` optionally for others. */
  | {
      type: 'mcp_request_resolved';
      requestId: string;
      outcome: McpRequestOutcome;
      answer?: string;
      reason?: string;
      /** For 'approved': whether the grant applies once or to the rest of the session. */
      scope?: 'once' | 'session';
    };

export type McpRequestOutcome = 'approved' | 'denied' | 'answered' | 'timeout' | 'cancelled';

/** Body of `POST /api/sessions/:id/mcp-requests/:requestId`. */
export type ResolveMcpRequestBody =
  /** 'approve' allows once; 'approve_session' also grants the tool for the session (if grantable). */
  | { decision: 'approve' | 'approve_session' | 'deny'; reason?: string }
  | { answer: string };

/** Canonical payload of the harness event log. Live WS frames carry the same payload. */
export type HarnessEventPayload = StreamEventPayload;

/**
 * One record of the canonical append-only per-conversation event log. Live WS frames
 * (`SequencedEvent`) carry the same payload; clients render only this payload type.
 */
export interface HarnessEvent {
  v: 1;
  /** UUID of this record. */
  id: string;
  /** Per-conversation, monotonic across daemon restarts, starting at 1. */
  seq: number;
  /** Session-local stream sequence that produced this record, when available. */
  sessionSeq?: number;
  /** Epoch milliseconds. */
  ts: number;
  agent: AgentType;
  conversationId: string;
  sessionId: string;
  event: HarnessEventPayload;
}

export interface SequencedEvent {
  seq: number;
  timestamp: string;
  event: StreamEventPayload;
}

export interface CreateSessionRequest {
  agent: AgentType;
  cwd: string;
  conversationId?: string;
  permissionMode?: ClaudePermissionMode;
  model?: string;
  effort?: EffortLevel;
  disableSkills?: boolean;
  safeMode?: boolean;
  /** Claude only: start with Claude in Chrome. Undefined = the stored value for the conversation. */
  chrome?: boolean;
  /** Optional allowlist of MCP server names for this session. Undefined = global defaults; [] = none. */
  enabledMcps?: string[];
  /** Skills turned off for this chat only: `ExtensionItem.id`s of `GET /api/extensions?agent=X`. */
  disabledSkillIds?: string[];
  /** Create an isolated Git worktree for this session when cwd is in a repository. */
  worktree?: boolean;
  /** Initial supervisor (post-turn verification) settings; unset fields use the project defaults. */
  supervisor?: Partial<SessionSupervisorSettings>;
  /** Native agent only: billing mode for this session. Undefined = the daemon's configured default. */
  billingMode?: NativeBillingMode;
  /** Set when this session continues a handoff from another session. */
  handoffFromSessionId?: string;
  /**
   * Never run this session without approvals: a `bypass` preset becomes `standard`, and agents
   * that cannot ask for approval run in plan mode. Sticky, and inherited by handoffs and delegations.
   */
  requireApprovals?: boolean;
  /** Gate GitHub issues and PRs opened by someone else. Sticky: false never clears it. */
  requireApprovalForExternalGithub?: boolean;
  /**
   * Turn the Browser grant on for a new chat. Ignored when `conversationId` is set (an existing chat
   * keeps its own grant) and for engines that cannot ask for approval. Never inherited.
   */
  browserTools?: boolean;
}

/** Local speech models offered for dictation: `base` is faster, `small` is more accurate. */
export type TranscriptionModel = 'base' | 'small';

export interface TranscriptionConfig {
  model: TranscriptionModel;
  /** `auto` or a Whisper language code such as `en` or `it` (some have three letters, e.g. `yue`). */
  language: string;
  /** Send voice-dictated messages immediately after transcription finishes. */
  autoSend: boolean;
}

/** `unsupported`: no local engine build exists for the daemon's platform. */
export type TranscriptionState = 'unsupported' | 'not_installed' | 'downloading' | 'ready' | 'failed';

export interface TranscriptionInfo extends TranscriptionConfig {
  /** State of the engine together with the currently selected model. */
  state: TranscriptionState;
  /** Bytes still to fetch when not installed, or the total of the running download. */
  downloadBytes: number;
  /** Progress of the running download; 0 otherwise. */
  downloadedBytes: number;
  /** Reason of the last failed download. */
  error?: string;
  /** Longest clip accepted by `POST /api/transcribe`; clients stop recording here. */
  maxDurationSec: number;
}

export type UpdateTranscriptionConfigRequest = Partial<TranscriptionConfig>;

export interface TranscribeResponse {
  text: string;
}

export type HandoffMode = 'off' | 'ask' | 'auto';

export interface HandoffConfig {
  mode: HandoffMode;
  /** Context usage percentage (10-95) at which a handoff is suggested/started. */
  thresholdPct: number;
  /** Absolute context tokens (20000-2000000, default 150000) at which a handoff is suggested/started, whichever of pct/tokens is reached first. */
  thresholdTokens?: number;
}

export interface HandoffConfigResponse extends HandoffConfig {
  /** Resolved Obsidian vault root where handoff notes are written. */
  vaultPath: string;
}

export interface HandoffRequest {
  agent?: AgentType;
  model?: string;
  effort?: EffortLevel;
  billingMode?: NativeBillingMode;
  /** Handoff note. Omitted = the pending note recorded by the agent, or the agent is asked to write one. */
  note?: string;
  /** What the user wants the new chat to do next. Sent with the first message, not saved in the note. */
  nextRequest?: string;
}

/** The handoff runs in the background; the result arrives as `handoff_completed` / `handoff_failed` on the session. */
export interface HandoffResponse {
  status: 'started';
}

export interface CheckpointListItem {
  seq: number;
  createdAt: string;
  label?: string;
  filesChanged?: string[];
}

export interface ListCheckpointsResponse {
  checkpoints: CheckpointListItem[];
}

export interface RewindSessionRequest {
  seq: number;
}

export interface RewindSessionResponse {
  restoredFiles: string[];
  conversationRewound: boolean;
  prompt: string;
  safetyRef: string;
}

export interface CreateSessionResponse {
  /** A running turn still uses another effort than `effort`. */
  effortPending?: boolean;
  sessionId: string;
  agent: AgentType;
  cwd: string;
  conversationId?: string;
  status: 'running' | 'idle';
  latestSeq?: number;
  resumeFromSeq?: number;
  /** Set when the last turn of this conversation was cut off and no newer turn started. */
  interrupted?: TurnInterruption;
  model?: string;
  chrome?: boolean;
  browser?: SessionBrowserStatus;
  effort?: EffortLevel;
  disableSkills?: boolean;
  safeMode?: boolean;
  billingMode?: NativeBillingMode;
  enabledMcps?: string[];
  disabledSkillIds?: string[];
  worktreePath?: string;
  worktreeBranch?: string;
  /** Main project folder (differs from `cwd` for worktree sessions); keys the verification checks. */
  projectCwd?: string;
  queuedMessages?: QueuedMessage[];
  subagents?: SubagentInfo[];
  sideAgents?: SideAgentInfo[];
  supervisor?: SessionSupervisorSettings;
  handoffFromSessionId?: string;
}

/** Settings that can change mid-chat; they apply from the next message. */
export interface UpdateSessionRequest {
  /** Pass null to go back to the agent's default model. */
  model?: string | null;
  /** Claude only: connects the session to the Claude in Chrome extension. */
  chrome?: boolean;
  /** Pass null to reset to CLI default effort. */
  effort?: EffortLevel | null;
  disableSkills?: boolean;
  safeMode?: boolean;
  /** Pass null to reset to global default MCPs; [] for no MCPs; string[] for a specific subset. */
  enabledMcps?: string[] | null;
  /** Skills turned off for this chat. null or [] clears it; absent leaves it unchanged. */
  disabledSkillIds?: string[] | null;
}

export interface SessionSettingsResponse {
  supervisor?: SessionSupervisorSettings;
  model?: string;
  chrome: boolean;
  effort?: EffortLevel;
  /** A running turn still uses another effort; the new one applies from the next turn. */
  effortPending?: boolean;
  disableSkills: boolean;
  safeMode: boolean;
  enabledMcps?: string[];
  disabledSkillIds?: string[];
}

export interface ModelOption {
  value: string;
  label: string;
  description?: string;
  group: string;
  /** Effort levels the model accepts; empty = not configurable, undefined = unknown. */
  efforts?: EffortLevel[];
}

export interface ModelsResponse {
  agent: AgentType;
  plan?: string;
  models: ModelOption[];
  /** What "no model selected" means for this agent. Absent from older daemons. */
  defaultModel?: {
    /** Ready-to-show line, e.g. "Currently Opus 5.6" or "Chosen by the agy CLI". */
    description: string;
    /** Listed entry that is the same as the default (claude's "default"); pickers hide it. */
    equivalentValue?: string;
  };
}

export interface SendMessageRequest {
  text: string;
  images?: ImageAttachment[];
}

export interface EnqueueMessageResponse {
  queued: boolean;
  item?: QueuedMessage;
  queue: QueuedMessage[];
}

export interface RemoveQueuedResponse {
  removed: boolean;
  queue: QueuedMessage[];
}

export interface InterruptSendResponse {
  sent: boolean;
  queue: QueuedMessage[];
}

export interface SendSideResponse {
  /** `sent`: the session was idle, so it went out as a normal message. */
  outcome: 'started' | 'queued' | 'sent';
  side?: SideAgentInfo;
  reason?: string;
  queue: QueuedMessage[];
}

export interface HealthResponse {
  ok: true;
  version: string;
  projectsRoot: string;
  /** Neutral folder for chats without a project; absent when the daemon has none. */
  generalDir?: string;
}

export interface QuotaBreakdown {
  label: string;
  fiveHourRemaining: number | null;
  weeklyRemaining: number | null;
  fiveHourResets?: string;
  weeklyResets?: string;
}

export interface AgentQuota {
  fiveHourRemaining: number | null;
  weeklyRemaining: number | null;
  fiveHourResets?: string;
  weeklyResets?: string;
  secondary?: QuotaBreakdown;
  updatedAt: string;
  error?: string;
}

export interface QuotaResponse {
  agy: AgentQuota;
  claude: AgentQuota;
}

export interface ExecRequest {
  cwd: string;
  command: string;
  ansi?: boolean;
}

export interface ExecResponse {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  cwd?: string;
  prompt?: string;
  shell?: string;
}

export interface ExecPromptResponse {
  cwd: string;
  prompt: string;
  shell: string;
}

export type AuthTicketPurpose = 'stream' | 'apk' | 'notifications' | 'terminal' | 'browser' | 'schedules';

export interface AuthTicketRequest {
  purpose: AuthTicketPurpose;
  /**
   * Session id for `stream` tickets, terminal id for `terminal` tickets. `browser` tickets take none:
   * they open the browser link.
   */
  sessionId?: string;
}

export interface CreateTerminalRequest {
  cwd: string;
  cols: number;
  rows: number;
}

export interface TerminalInfoResponse {
  id: string;
  cwd: string;
  shell: string;
  exited: boolean;
  exitCode: number | null;
}

/** Client → daemon frames on `/api/terminals/:id/stream` (JSON text frames). */
export type TerminalClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number };

/**
 * Daemon → client control frames (JSON text). Terminal output itself is sent as binary frames.
 * `replay` precedes the buffered output re-sent on every (re)connect.
 */
export type TerminalServerMessage = { type: 'replay' } | { type: 'exit'; code: number | null };

export interface AuthTicketResponse {
  ticket: string;
  expiresInMs: number;
}

export type PowerReadingSource = 'battery-discharge' | 'apu-ppt' | 'fallback';

export interface KeepAwakeStatus {
  enabled: boolean;
  active: boolean;
  supported: boolean;
  backend?: string;
  error?: string;
}

export interface UpdateKeepAwakeRequest {
  enabled: boolean;
}

export interface SystemMetricsResponse {
  timestamp: string;
  hostname: string;
  uptimeSeconds: number;
  keepAwake?: KeepAwakeStatus;
  cpu: {
    usagePercent: number | null;
    cores: number;
    loadAvg: [number, number, number];
  };
  memory: {
    usedBytes: number;
    totalBytes: number;
    usedPercent: number;
  };
  temperatures: {
    cpuC: number | null;
    gpuC: number | null;
    nvmeC: number | null;
  };
  fanRpm: number | null;
  battery: {
    present: boolean;
    acOnline: boolean | null;
    status: string | null;
    capacityPercent: number | null;
    powerWatts: number | null;
  };
  power: {
    currentWatts: number;
    apuWatts: number | null;
    overheadWatts: number;
    source: PowerReadingSource;
  };
  energy: {
    pricePerKwh: number;
    todayKey: string;
    todayKwh: number;
    todayCostEur: number;
    todaySeconds: number;
    monthKey: string;
    monthKwh: number;
    monthCostEur: number;
    monthSeconds: number;
    projectedDayCostEur: number;
    projectedMonthCostEur: number;
  };
}

export interface UpdateEnergySettingsRequest {
  pricePerKwh?: number;
  overheadWatts?: number;
  reset?: 'today' | 'month' | 'all';
}

export type NotificationKind =
  | 'turn_complete'
  | 'error'
  | 'question'
  | 'schedule_started'
  | 'schedule_completed'
  | 'schedule_failed';

export interface NotificationItem {
  id: string;
  sessionId: string;
  conversationId?: string;
  scheduleId?: string;
  agent: AgentType;
  projectName: string;
  cwd: string;
  preview: string;
  kind: NotificationKind;
  createdAt: string;
  read: boolean;
}

export interface NotificationsResponse {
  notifications: NotificationItem[];
}

export interface MarkNotificationsReadRequest {
  ids?: string[];
  conversationId?: string;
  sessionId?: string;
  all?: boolean;
}

export type NotificationStreamEvent =
  | { type: 'snapshot'; notifications: NotificationItem[] }
  | { type: 'created'; notification: NotificationItem }
  | { type: 'read'; ids: string[] };

export interface OpenObsidianRequest {
  path: string;
  project?: string;
}

export interface OpenObsidianResponse {
  uri: string;
  vault: string;
  vaultFile: string;
  imported: boolean;
}

export interface ManagedMcpStdio {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Allow every tool of this server (`mcp__<id>__*`) without prompting. */
  autoAllow?: boolean;
  /** Only `false` is stored. A PUT without this field keeps the stored state, so older clients don't reset it. */
  enabled?: boolean;
}

export interface ManagedMcpHttp {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
  autoAllow?: boolean;
  /** See `ManagedMcpStdio.enabled`. */
  enabled?: boolean;
}

export type ManagedMcpServer = ManagedMcpStdio | ManagedMcpHttp;
export type ManagedMcpServers = Record<string, ManagedMcpServer>;

/** tillr-managed MCP servers: a common set plus per-engine overrides (same id wins). */
export interface ManagedMcpConfig {
  common?: ManagedMcpServers;
  engines?: Partial<Record<AgentType, ManagedMcpServers>>;
}

/** Engines with a per-session MCP injection path. */
export const MANAGED_MCP_ENGINES: readonly AgentType[] = ['claude', 'agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native'];
/** Placeholder returned in place of secret values by `GET /api/mcp/servers`. */
export const MANAGED_MCP_REDACTED = '********';

export const KNOWN_QUOTA_BUCKETS = ['agy:gemini', 'agy:claude', 'claude'] as const;
export type QuotaBucketId = (typeof KNOWN_QUOTA_BUCKETS)[number] | (string & {});

export interface QuotaPacedBucketConfig {
  bucket: QuotaBucketId;
  enabled?: boolean;
  model?: string;
  effort?: string;
  priority?: number;
  maxConcurrent?: number;
}

export interface QuotaPacedTimeWindow {
  name?: string;
  /** 0 = Sunday .. 6 = Saturday in the configured timezone. */
  days?: number[];
  /** Local wall-clock start time (`HH:MM`, 00:00–23:59). */
  startTime: string;
  /** Local wall-clock end time (`HH:MM`, 00:00–23:59). May be earlier than startTime for overnight windows. */
  endTime: string;
  minFiveHourPct: number;
  minWeeklyPct?: number;
  allowRun?: boolean;
  allowExpiringSurplus?: boolean;
  expiringThresholdMs?: number;
  maxDurationMs?: number;
}

export interface QuotaPacedTrigger {
  kind: 'quota_paced';
  buckets: QuotaPacedBucketConfig[];
  timezone?: string;
  windows?: QuotaPacedTimeWindow[];
  minDurationMs?: number;
  maxDurationMs?: number;
  gracePeriodMs?: number;
  maxConcurrentGlobal?: number;
}

export type ScheduleTrigger =
  | { kind: 'at'; runAt: string }
  | { kind: 'interval'; everyMs: number }
  | { kind: 'cron'; expression: string; timezone?: string }
  | {
      kind: 'quota_ready';
      bucket: QuotaBucketId;
      minFiveHourPct?: number;
      requireWeeklyAvailable?: boolean;
      waitForReset?: boolean;
    }
  | QuotaPacedTrigger;

export interface ScheduleIssueWorkerConfig {
  enabled?: boolean; // default true when object is present
  repo?: string; // optional "owner/name"; inferred from cwd by gh when omitted
  includeLabels?: string[]; // case-insensitive; issue must match at least one when non-empty
  excludeLabels?: string[]; // case-insensitive; skip if issue has any
  excludeKeywords?: string[]; // case-insensitive substring match against title or body
  excludeNumbers?: number[]; // skip specific issue numbers
  assignee?: string; // 'none' for unassigned, or GitHub username (case-insensitive)
  milestone?: string; // milestone title (case-insensitive)
  order?: 'oldest' | 'newest'; // default 'oldest'
  skipWithOpenPr?: boolean; // default true
  promptTemplate?: string; // optional template supporting {{number}}, {{title}}, {{body}}, {{url}}, {{labels}}
  noIssueRetryMs?: number; // delay when zero eligible issues exist (default 1h)
  issues?: boolean; // default true; false picks pull requests only
  /** Open pull requests to pick besides issues; every flag defaults to false. */
  pullRequests?: {
    dependabot?: boolean;
    own?: boolean;
    others?: boolean;
    /** Squash-merge when green. Never applies to PRs from `others`. */
    autoMerge?: boolean;
  };
}

export type OrchItemOutcome =
  | 'merged'
  | 'auto_merge'
  | 'needs_human'
  | 'parked'
  | 'ci_timeout'
  | 'review_error'
  | 'error';

export type OrchRunOutcome =
  | OrchItemOutcome
  | 'no_ready_issues'
  | 'deferred_locked'
  | 'mixed';

export interface OrchRunItem {
  issueNumber: number;
  issueUrl?: string;
  prNumber?: number;
  prUrl?: string;
  outcome: OrchItemOutcome;
  reason?: string;
}

export type ScheduleAction =
  | {
      kind: 'new_session';
      cwd: string;
      agent: AgentType;
      prompt: string;
      model?: string;
      effort?: EffortLevel;
      permissionMode?: ClaudePermissionMode;
      safeMode?: boolean;
      worktree?: boolean;
      browserTools?: boolean;
      disableSkills?: boolean;
      billingMode?: NativeBillingMode;
      issueWorker?: ScheduleIssueWorkerConfig;
      /** Ask the user before touching GitHub issues and PRs opened by someone else. */
      requireApprovalForExternalGithub?: boolean;
    }
  | {
      kind: 'follow_up';
      sessionId: string;
      prompt: string;
      /** Ask the user before touching GitHub issues and PRs opened by someone else. */
      requireApprovalForExternalGithub?: boolean;
    }
  | { kind: 'shell'; cwd: string; command: string; timeoutMs?: number }
  | {
      kind: 'orch';
      cwd: string;
      maxIssues?: number;
    };

/** A GitHub issue or PR opened by someone else, as shown in an approval request. */
export interface ExternalGithubItem {
  /** Stable lowercase id, `owner/repo#number`. */
  key: string;
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  /** GitHub login; absent when it could not be determined. */
  author?: string;
  url: string;
}

export interface PendingExternalApproval extends ExternalGithubItem {
  requestedAt: string;
}

export interface DecideExternalApprovalRequest {
  key: string;
  decision: 'approve' | 'reject';
}

export type ScheduleMissedPolicy = 'skip' | 'run_now';

export type ScheduleJobStatus =
  | 'scheduled'
  | 'waiting_quota'
  | 'running'
  | 'completed'
  | 'failed'
  | 'paused'
  | 'cancelled';

export type ScheduleRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface QuotaPacedBucketDecision {
  bucket: QuotaBucketId;
  eligible: boolean;
  score?: number;
  reason?: string;
  fiveHourRemaining?: number;
  weeklyRemaining?: number;
  fiveHourResetsAt?: string;
  weeklyResetsAt?: string;
  weeklyPaceRatio?: number;
  expiringSurplus?: boolean;
}

export interface QuotaPacedDecision {
  shouldRun: boolean;
  selectedBucket?: QuotaBucketId;
  selectedModel?: string;
  selectedEffort?: string;
  reason: string;
  activeWindowName?: string;
  reserveFloorFiveHourPct?: number;
  computedMaxDurationMs?: number;
  nextWakeupAt?: string;
  nextWakeupReason?: 'quota_reset' | 'window_transition' | 'poll_fallback' | 'concurrency_wait';
  candidates: QuotaPacedBucketDecision[];
}

export interface ScheduleQuotaStatus {
  remainingFiveHourPct?: number;
  remainingWeeklyPct?: number;
  resetsAt?: string;
  nextCheckAt?: string;
  checkedAt?: string;
  reason?: string;
  note?: string;
  decision?: QuotaPacedDecision;
  /** Open issues the last issue-worker check passed over (capped, set only when none was eligible). */
  skippedIssues?: ScheduleSkippedIssue[];
}

export type ScheduleIssueSkipReason =
  | 'excluded'
  | 'in_flight'
  | 'open_pr'
  | 'labels'
  | 'keywords'
  | 'assignee'
  | 'milestone'
  | 'rejected'
  | 'draft'
  | 'handled';

export interface ScheduleSkippedIssue {
  number: number;
  title: string;
  reason: ScheduleIssueSkipReason;
  /** The linked open PR, when `reason` is `open_pr`. */
  prNumber?: number;
  /** Absent means issue. */
  itemKind?: 'issue' | 'pr';
}

export interface ScheduleRun {
  id: string;
  jobId: string;
  status: ScheduleRunStatus;
  triggeredAt: string;
  completedAt?: string;
  triggerReason: string;
  sessionId?: string;
  /** Worktree the run works in; while it exists the run may hold its issue. */
  worktreePath?: string;
  exitCode?: number;
  output?: string;
  error?: string;
  selectedBucket?: QuotaBucketId;
  computedMaxDurationMs?: number;
  decisionSummary?: string;
  decision?: QuotaPacedDecision;
  issueNumber?: number;
  issueTitle?: string;
  /** Lowercase `owner/repo` the issue belongs to; absent on old runs or when unresolved. */
  issueRepo?: string;
  /** Absent means issue; for `pr` the issue fields above describe the pull request. */
  itemKind?: 'issue' | 'pr';
  /** PR head commit when the run picked it, so the same commit is not picked again. */
  prHeadSha?: string;
  wrapUpSentAt?: string;
  timedOut?: boolean;
  /** Epoch ms when the user manually released this run's hold on its issue. */
  releasedAt?: number;
  orchOutcome?: OrchRunOutcome;
  orchItems?: OrchRunItem[];
}

export type HeldIssueReason = 'in_progress' | 'completed_worktree' | 'unpublished_work' | 'live_chat';

export interface HeldIssue {
  issueNumber: number;
  issueTitle?: string;
  /** Absent means issue. */
  itemKind?: 'issue' | 'pr';
  runId: string;
  jobId: string;
  jobName: string;
  sessionId?: string;
  runStatus: ScheduleRunStatus;
  startedAt: number;
  finishedAt?: number;
  reason: HeldIssueReason;
  hasUnpublishedWork: boolean;
  releasable: boolean;
  worktreePath?: string;
}

export interface HeldIssuesResponse {
  heldIssues: HeldIssue[];
}

export interface ReleaseHeldIssueRequest {
  confirmUnpublished?: boolean;
}

export interface ReleaseHeldIssueResponse {
  released: boolean;
  issueNumber: number;
  heldIssues: HeldIssue[];
}

export interface ScheduleJob {
  id: string;
  name: string;
  trigger: ScheduleTrigger;
  action: ScheduleAction;
  missedPolicy: ScheduleMissedPolicy;
  status: ScheduleJobStatus;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastRunId?: string;
  lastError?: string;
  quotaStatus?: ScheduleQuotaStatus;
  /** Set while the schedule waits for the user to approve work on someone else's issue. */
  pendingExternalApproval?: PendingExternalApproval;
  runCount: number;
}

export interface CreateScheduleRequest {
  name: string;
  trigger: ScheduleTrigger;
  action: ScheduleAction;
  missedPolicy?: ScheduleMissedPolicy;
}

export interface UpdateScheduleRequest {
  name?: string;
  trigger?: ScheduleTrigger;
  action?: ScheduleAction;
  missedPolicy?: ScheduleMissedPolicy;
}

export interface ScheduleListResponse {
  jobs: ScheduleJob[];
}

export interface ScheduleGithubReposResponse {
  /** `owner/name` of every GitHub remote of the folder; empty when there is none or git fails. */
  repos: string[];
  /** Folder that was inspected, as resolved by the daemon. */
  cwd: string;
}

export interface ScheduleRunsResponse {
  runs: ScheduleRun[];
}

export type ScheduleStreamEvent =
  | { type: 'snapshot'; jobs: ScheduleJob[] }
  | { type: 'job_updated'; job: ScheduleJob }
  | { type: 'job_deleted'; id: string }
  | { type: 'run_updated'; run: ScheduleRun };
