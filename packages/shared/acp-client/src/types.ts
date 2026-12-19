import type {
  AgentApp,
  AvailableCommand,
  ConfigOptionUpdate,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
  InitializeResponse,
  ListSessionsResponse,
  McpServer,
  NewSessionResponse,
  PermissionOption,
  PlanEntry,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionId,
  SessionModeState,
  SessionUpdate,
  StopReason,
  Stream,
  ToolCall,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";

export interface AcpTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
}

export type PermissionPolicy = "ask" | "allow-once" | "allow-always" | "deny";

export type PermissionHandler = (
  request: RequestPermissionRequest,
  signal: AbortSignal,
) => Promise<RequestPermissionResponse> | RequestPermissionResponse;

export type ElicitationHandler = (
  request: CreateElicitationRequest,
  signal: AbortSignal,
) => Promise<CreateElicitationResponse> | CreateElicitationResponse;

export interface AntigravitySpawnOptions {
  /** Path or binary name for Antigravity CLI. Defaults to `"agy"`. */
  command?: string;
  /** Extra CLI arguments appended after `acp`. */
  extraArgs?: string[];
  /** Working directory for the spawned `agy acp` process and default session cwd. */
  cwd?: string;
  /** Additional workspace directories passed via `--add-dir`. */
  addDirs?: string[];
  /** Run `agy acp` with `--sandbox`. */
  sandbox?: boolean;
  /** Run `agy acp` with `--dangerously-skip-permissions`. */
  dangerouslySkipPermissions?: boolean;
  /** Pass `--disable-telemetry` to `agy acp`. Defaults to `true`. */
  disableTelemetry?: boolean;
  /** Optional custom agent name passed via `--agent`. */
  agent?: string;
  /** Extra environment variables merged into `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface AntigravityAcpClientOptions extends AntigravitySpawnOptions {
  /** Client identification sent during ACP `initialize`. */
  clientInfo?: {
    name: string;
    version: string;
  };
  /** Default permission policy when no custom `onPermissionRequest` is provided. */
  permissionPolicy?: PermissionPolicy;
  /** Custom interactive permission handler (used when `permissionPolicy === "ask"`). */
  onPermissionRequest?: PermissionHandler;
  /** Custom interactive handler for ACP `elicitation/create` questions (forms & URLs). */
  onElicitationRequest?: ElicitationHandler;
  /**
   * Maximum time in ms to wait for a human permission decision before failing closed.
   * Defaults to 480_000 (8 minutes).
   */
  permissionTimeoutMs?: number;
  /**
   * Maximum time in ms to wait for a human elicitation answer before cancelling.
   * Defaults to 480_000 (8 minutes).
   */
  elicitationTimeoutMs?: number;
  /** Timeout in ms for `initialize`. Defaults to 30_000. */
  initTimeoutMs?: number;
  /** Timeout in ms for session lifecycle calls (`session/new`, `session/load`, etc.). Defaults to 20_000. */
  sessionOpTimeoutMs?: number;
  /** Optional MCP servers attached to `session/new`, `session/load`, and `session/resume`. */
  mcpServers?: McpServer[] | (() => McpServer[]);
  /** Listener invoked for every non-suppressed `session/update` notification from ACP. */
  onSessionUpdate?: (sessionId: SessionId, update: SessionUpdate) => void;
  /** Listener for redacted diagnostic stderr lines emitted by `agy acp`. */
  onStderr?: (line: string) => void;
  /** Optional in-process ACP target (for testing without spawning a child process). */
  transport?: Stream | AgentApp;
}

export interface AcpEditDiff {
  path: string;
  oldText?: string;
  newText: string;
}

export interface TrackedToolCall {
  toolCallId: string;
  title: string;
  name?: string | null;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  locations: string[];
  diffs: AcpEditDiff[];
  outputText?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface TrackedSubagent {
  sessionId: SessionId;
  parentSessionId: SessionId;
  title?: string;
  description?: string;
  state?: string;
  lastActivity?: string;
}

export interface PromptProgressEvent {
  type:
    | "text"
    | "thought"
    | "tool_call"
    | "tool_call_update"
    | "plan"
    | "mode"
    | "config"
    | "commands"
    | "subagent"
    | "subagent_message"
    | "notice"
    | "quota_notice"
    | "raw";
  sessionId: SessionId;
  delta?: string;
  toolCall?: TrackedToolCall;
  plan?: PlanEntry[];
  planMarkdown?: string;
  subagent?: TrackedSubagent;
  commands?: AvailableCommand[];
  modeId?: string;
  notice?: string;
  update: SessionUpdate;
}

export interface PromptTurnOptions {
  /** Target session ID; defaults to the client's active session (creating one if needed). */
  sessionId?: SessionId;
  /** Working directory used if a new session must be created lazily. */
  cwd?: string;
  /** Optional additional content blocks (e.g. embedded context or images). */
  extraBlocks?: ContentBlock[];
  /** AbortSignal that sends `session/cancel` to Antigravity when triggered. */
  signal?: AbortSignal;
  /** Per-turn streaming callback for UI / progress updates. */
  onProgress?: (event: PromptProgressEvent) => void;
}

export interface PromptTurnResult {
  sessionId: SessionId;
  stopReason: StopReason;
  text: string;
  thoughts: string;
  toolCalls: TrackedToolCall[];
  diffs: AcpEditDiff[];
  plan: PlanEntry[];
  subagents: TrackedSubagent[];
  notices: string[];
  quotaNotice?: string;
  usage?: AcpTurnUsage | null;
  rawResponse: PromptResponse;
}

export interface ClientStatusSnapshot {
  connected: boolean;
  pid: number | null;
  activeSessionId: SessionId | null;
  heldSessionCount: number;
  cwd: string;
  agentName: string | null;
  currentModeId: string | null;
  availableModes: Array<{ id: string; name: string; description?: string | null }>;
  availableCommands: AvailableCommand[];
  mcpServerNames: string[];
  configOptions: SessionConfigOption[];
  permissionPolicy: PermissionPolicy;
  rememberedPermissions: number;
  agentInfo: InitializeResponse["agentInfo"] | null;
  agentCapabilities: InitializeResponse["agentCapabilities"] | null;
  recentStderr: string[];
}

export type {
  AgentApp,
  AvailableCommand,
  ConfigOptionUpdate,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
  InitializeResponse,
  ListSessionsResponse,
  McpServer,
  NewSessionResponse,
  PermissionOption,
  PlanEntry,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionId,
  SessionModeState,
  SessionUpdate,
  StopReason,
  Stream,
  ToolCall,
  ToolCallUpdate,
};
