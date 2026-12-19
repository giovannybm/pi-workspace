import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type AvailableCommand,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type ListSessionsResponse,
  type McpServer,
  type NewSessionResponse,
  type PermissionOption,
  type PlanEntry,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionId,
  type SessionModeState,
  type SessionUpdate,
  type ToolCallContent,
} from "@agentclientprotocol/sdk";
import { isQuotaNotice, redactText } from "./redact.js";
import type {
  AcpEditDiff,
  AcpTurnUsage,
  AntigravityAcpClientOptions,
  ClientStatusSnapshot,
  ElicitationHandler,
  PermissionHandler,
  PermissionPolicy,
  PromptProgressEvent,
  PromptTurnOptions,
  PromptTurnResult,
  TrackedSubagent,
  TrackedToolCall,
} from "./types.js";

const MAX_STDERR_LINES = 40;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_OP_TIMEOUT_MS = 20_000;
const DEFAULT_PERMISSION_TIMEOUT_MS = 480_000;

type SpawnedAgyProcess = ChildProcessByStdio<Writable, Readable, Readable>;

interface TurnCollector {
  sessionId: SessionId;
  textChunks: string[];
  thoughtChunks: string[];
  toolCalls: Map<string, TrackedToolCall>;
  plan: PlanEntry[];
  subagents: Map<SessionId, TrackedSubagent>;
  notices: string[];
  quotaNotice?: string;
  onProgress?: (event: PromptProgressEvent) => void;
}

/**
 * Selects a permission option matching a static policy.
 */
export function resolvePermissionByPolicy(
  options: PermissionOption[],
  policy: Exclude<PermissionPolicy, "ask">,
): RequestPermissionResponse {
  if (policy === "deny") {
    const reject =
      options.find((opt) => opt.kind === "reject_once") ??
      options.find((opt) => opt.kind === "reject_always");
    return reject
      ? { outcome: { outcome: "selected", optionId: reject.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  const preferredKind = policy === "allow-always" ? "allow_always" : "allow_once";
  const fallbackKind = policy === "allow-always" ? "allow_once" : "allow_always";
  const chosen =
    options.find((opt) => opt.kind === preferredKind) ??
    options.find((opt) => opt.kind === fallbackKind);

  return chosen
    ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

function extractTextFromContentBlock(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource_link":
      return `[resource: ${block.name || block.uri}]`;
    case "resource":
      return "text" in block.resource ? block.resource.text : `[blob: ${block.resource.uri}]`;
    case "image":
      return `[image: ${block.mimeType}]`;
    case "audio":
      return `[audio: ${block.mimeType}]`;
    default:
      return "";
  }
}

function extractToolDiffs(content?: ToolCallContent[] | null): AcpEditDiff[] {
  if (!content || content.length === 0) return [];
  const diffs: AcpEditDiff[] = [];
  for (const item of content) {
    if (item.type === "diff") {
      diffs.push({
        path: item.path,
        oldText: item.oldText ?? undefined,
        newText: item.newText,
      });
    }
  }
  return diffs;
}

function extractToolContentText(content?: ToolCallContent[] | null): string | undefined {
  if (!content || content.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "content") {
      const text = extractTextFromContentBlock(item.content);
      if (text) parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function permissionMemoryKey(request: RequestPermissionRequest): string {
  const kind = request.toolCall.kind ?? "unknown";
  const title = request.toolCall.title ?? request.toolCall.name ?? request.toolCall.toolCallId;
  return `${kind}|${title}`;
}

export function buildAgyAcpArgs(options: AntigravityAcpClientOptions): string[] {
  const args: string[] = ["acp", "--stdio"];
  if (options.disableTelemetry !== false) {
    args.push("--disable-telemetry");
  }
  if (options.sandbox) {
    args.push("--sandbox");
  }
  if (options.dangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions");
  }
  if (options.agent) {
    args.push("--agent", options.agent);
  }
  if (options.addDirs) {
    for (const dir of options.addDirs) {
      args.push("--add-dir", dir);
    }
  }
  if (options.extraArgs) {
    args.push(...options.extraArgs);
  }
  return args;
}

function extractUsage(rawResponse: PromptResponse): AcpTurnUsage | null {
  const candidate = (rawResponse as Record<string, unknown>).usage;
  if (!candidate || typeof candidate !== "object") return null;
  const u = candidate as Record<string, unknown>;
  const out: AcpTurnUsage = {};
  if (typeof u.inputTokens === "number") out.inputTokens = u.inputTokens;
  if (typeof u.outputTokens === "number") out.outputTokens = u.outputTokens;
  if (typeof u.totalTokens === "number") out.totalTokens = u.totalTokens;
  if (typeof u.cachedReadTokens === "number") out.cachedReadTokens = u.cachedReadTokens;
  if (typeof u.cachedWriteTokens === "number") out.cachedWriteTokens = u.cachedWriteTokens;
  if (typeof u.thoughtTokens === "number") out.thoughtTokens = u.thoughtTokens;
  return Object.keys(out).length > 0 ? out : null;
}

async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([operation(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Reusable, production-hardened ACP client for `agy acp` (or an injected ACP stream/app).
 *
 * Incorporates hard-won lessons from real-world `agy acp` integrations:
 * - Held-session reuse without redundant `session/load` (prevents agy replay races)
 * - `session/update` suppression during `session/load` history replay
 * - `windowsHide: true` and process-group teardown on POSIX
 * - `stdin` EPIPE protection + redacted stderr diagnostics
 * - Fail-closed parked permission prompts with per-connection `*_always` memory
 * - Native diff extraction, legacy approved-echo filtering, and quota notice detection
 */
export class AntigravityAcpClient {
  private readonly options: AntigravityAcpClientOptions;
  private process: SpawnedAgyProcess | null = null;
  private connection: ClientConnection | null = null;
  private initResponse: InitializeResponse | null = null;
  private activeSessionId: SessionId | null = null;
  private modeState: SessionModeState | null = null;
  private configOptions: SessionConfigOption[] = [];
  private availableCommands: AvailableCommand[] = [];
  private readonly subagents = new Map<SessionId, TrackedSubagent>();
  private permissionPolicy: PermissionPolicy;
  private permissionHandler?: PermissionHandler;
  private elicitationHandler?: ElicitationHandler;
  private readonly recentStderr: string[] = [];
  private readonly collectors = new Map<SessionId, Set<TurnCollector>>();
  private readonly heldSessions = new Set<SessionId>();
  private readonly permissionMemory = new Map<string, PermissionOption["kind"]>();
  private readonly pendingPermissions = new Set<() => void>();
  private readonly pendingElicitations = new Map<string, () => void>();
  private readonly anonymousElicitations = new Set<() => void>();
  private suppressUpdates = false;
  private connectingPromise: Promise<InitializeResponse> | null = null;

  constructor(options: AntigravityAcpClientOptions = {}) {
    this.options = options;
    this.permissionPolicy = options.permissionPolicy ?? "ask";
    this.permissionHandler = options.onPermissionRequest;
    this.elicitationHandler = options.onElicitationRequest;
  }

  get isConnected(): boolean {
    return this.connection !== null && !this.connection.signal.aborted;
  }

  get sessionId(): SessionId | null {
    return this.activeSessionId;
  }

  get initializeResult(): InitializeResponse | null {
    return this.initResponse;
  }

  setPermissionPolicy(policy: PermissionPolicy): void {
    this.permissionPolicy = policy;
  }

  getPermissionPolicy(): PermissionPolicy {
    return this.permissionPolicy;
  }

  setPermissionHandler(handler?: PermissionHandler): void {
    this.permissionHandler = handler;
  }

  setElicitationHandler(handler?: ElicitationHandler): void {
    this.elicitationHandler = handler;
  }

  clearPermissionMemory(): void {
    this.permissionMemory.clear();
  }

  getAvailableCommands(): AvailableCommand[] {
    return [...this.availableCommands];
  }

  getSubagents(): TrackedSubagent[] {
    return Array.from(this.subagents.values());
  }

  /**
   * Selects a session already held by this live `agy acp` process without invoking
   * `session/load` (avoids history-replay completion races).
   */
  reuseHeldSession(sessionId: SessionId): boolean {
    if (!this.heldSessions.has(sessionId)) {
      return false;
    }
    this.activeSessionId = sessionId;
    return true;
  }

  getStatus(): ClientStatusSnapshot {
    return {
      connected: this.isConnected,
      pid: this.process?.pid ?? null,
      activeSessionId: this.activeSessionId,
      heldSessionCount: this.heldSessions.size,
      cwd: this.options.cwd ?? process.cwd(),
      agentName: this.options.agent ?? null,
      currentModeId: this.modeState?.currentModeId ?? null,
      availableModes:
        this.modeState?.availableModes.map((mode) => ({
          id: mode.id,
          name: mode.name,
          description: mode.description,
        })) ?? [],
      availableCommands: [...this.availableCommands],
      mcpServerNames: this.resolveMcpServers().map((s) => s.name),
      configOptions: [...this.configOptions],
      permissionPolicy: this.permissionPolicy,
      rememberedPermissions: this.permissionMemory.size,
      agentInfo: this.initResponse?.agentInfo ?? null,
      agentCapabilities: this.initResponse?.agentCapabilities ?? null,
      recentStderr: [...this.recentStderr],
    };
  }

  private resolveMcpServers(): McpServer[] {
    if (!this.options.mcpServers) return [];
    return typeof this.options.mcpServers === "function"
      ? this.options.mcpServers()
      : this.options.mcpServers;
  }

  private getSessionOpTimeoutMs(): number {
    return this.options.sessionOpTimeoutMs ?? DEFAULT_SESSION_OP_TIMEOUT_MS;
  }

  /**
   * Starts `agy acp` (unless already connected) and completes the ACP `initialize` handshake.
   */
  async connect(): Promise<InitializeResponse> {
    if (this.isConnected && this.initResponse) {
      return this.initResponse;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = this.doConnect().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  private async doConnect(): Promise<InitializeResponse> {
    const app = client({
      name: this.options.clientInfo?.name ?? "pi-antigravity-acp-client",
    })
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        if (this.suppressUpdates) {
          return;
        }
        this.handleSessionUpdate(params.sessionId, params.update);
      })
      .onRequest(CLIENT_METHODS.session_request_permission, async ({ params }) => {
        return this.handlePermissionRequest(params);
      })
      .onRequest(CLIENT_METHODS.elicitation_create, async ({ params }) => {
        return this.handleElicitationRequest(params);
      })
      .onNotification(CLIENT_METHODS.elicitation_complete, ({ params }) => {
        const cancel = this.pendingElicitations.get(params.elicitationId);
        if (cancel) {
          this.pendingElicitations.delete(params.elicitationId);
          cancel();
        }
      });

    let connection: ClientConnection;

    if (this.options.transport) {
      if ("connect" in this.options.transport) {
        connection = app.connect(this.options.transport);
      } else {
        connection = app.connect(this.options.transport);
      }
    } else {
      const command = this.options.command ?? "agy";
      const args = buildAgyAcpArgs(this.options);
      const cwd = this.options.cwd ?? process.cwd();

      const child = spawn(command, args, {
        cwd,
        env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      this.process = child;
      this.attachStderrReader(child);

      // Guard against unhandled EPIPE if the server dies mid-write.
      child.stdin.on("error", (err) => {
        this.pushStderr(`[stdin error] ${err.message}`);
      });

      child.once("error", (err) => {
        this.pushStderr(`[spawn error] ${err.message}`);
      });

      child.once("exit", () => {
        if (this.process === child) {
          this.process = null;
        }
        this.drainPendingPermissions();
      });

      const stdoutWeb = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
      const stdinWeb = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
      const stream = ndJsonStream(stdinWeb, stdoutWeb);
      connection = app.connect(stream);
    }

    this.connection = connection;

    connection.closed.then(() => {
      if (this.connection === connection) {
        this.connection = null;
        this.heldSessions.clear();
        this.permissionMemory.clear();
        this.drainPendingPermissions();
      }
    });

    try {
      const initTimeout = this.options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
      const init = await withTimeout<InitializeResponse>(
        (signal) =>
          connection.agent.request(
            AGENT_METHODS.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientInfo: this.options.clientInfo ?? {
                name: "pi-antigravity-acp",
                version: "0.1.0",
              },
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
                subagents: {},
                plan: {},
                ...(this.elicitationHandler
                  ? { elicitation: { form: {}, url: {} } }
                  : {}),
              },
            },
            { cancellationSignal: signal },
          ),
        initTimeout,
        "ACP initialize",
      );
      this.initResponse = init;
      return init;
    } catch (error) {
      await this.dispose();
      const stderrSummary =
        this.recentStderr.length > 0
          ? `\nRecent stderr:\n${this.recentStderr.slice(-8).join("\n")}`
          : "";
      throw new Error(
        `Failed to initialize Antigravity ACP server: ${redactText(error instanceof Error ? error.message : String(error))}${stderrSummary}`,
        { cause: error },
      );
    }
  }

  private pushStderr(rawLine: string): void {
    const clean = redactText(rawLine).trim();
    if (!clean) return;
    this.recentStderr.push(clean);
    if (this.recentStderr.length > MAX_STDERR_LINES) {
      this.recentStderr.shift();
    }
    this.options.onStderr?.(clean);
  }

  private attachStderrReader(child: SpawnedAgyProcess): void {
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      this.pushStderr(line);
    });
  }

  private drainPendingPermissions(): void {
    for (const cancel of Array.from(this.pendingPermissions)) {
      cancel();
    }
    this.pendingPermissions.clear();
    for (const cancel of Array.from(this.pendingElicitations.values())) {
      cancel();
    }
    this.pendingElicitations.clear();
    for (const cancel of Array.from(this.anonymousElicitations)) {
      cancel();
    }
    this.anonymousElicitations.clear();
  }

  private requireConnection(): ClientConnection {
    if (!this.connection || this.connection.signal.aborted) {
      throw new Error("Antigravity ACP client is not connected. Call connect() first.");
    }
    return this.connection;
  }

  async newSession(cwd?: string): Promise<NewSessionResponse> {
    await this.connect();
    const conn = this.requireConnection();
    const resolvedCwd = cwd ?? this.options.cwd ?? process.cwd();
    const res = await withTimeout(
      (signal) =>
        conn.agent.request(
          AGENT_METHODS.session_new,
          {
            cwd: resolvedCwd,
            mcpServers: this.resolveMcpServers(),
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/new",
    );
    this.activeSessionId = res.sessionId;
    this.heldSessions.add(res.sessionId);
    this.modeState = res.modes ?? null;
    this.configOptions = res.configOptions ?? [];
    return res;
  }

  async ensureSession(cwd?: string): Promise<SessionId> {
    await this.connect();
    if (this.activeSessionId) {
      return this.activeSessionId;
    }
    const created = await this.newSession(cwd);
    return created.sessionId;
  }

  async resumeSession(sessionId: SessionId, cwd?: string): Promise<ResumeSessionResponse> {
    await this.connect();
    if (this.heldSessions.has(sessionId)) {
      this.activeSessionId = sessionId;
      return {
        modes: this.modeState,
        configOptions: this.configOptions,
      };
    }
    const conn = this.requireConnection();
    const res = await withTimeout(
      (signal) =>
        conn.agent.request(
          AGENT_METHODS.session_resume,
          {
            sessionId,
            cwd: cwd ?? this.options.cwd ?? process.cwd(),
            mcpServers: this.resolveMcpServers(),
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/resume",
    );
    this.activeSessionId = sessionId;
    this.heldSessions.add(sessionId);
    if (res.modes !== undefined) {
      this.modeState = res.modes ?? null;
    }
    if (res.configOptions !== undefined) {
      this.configOptions = res.configOptions ?? [];
    }
    return res;
  }

  async loadSession(sessionId: SessionId, cwd?: string): Promise<void> {
    await this.connect();
    // Avoid re-loading a session this process already holds (agy replay race).
    if (this.heldSessions.has(sessionId)) {
      this.activeSessionId = sessionId;
      return;
    }
    const conn = this.requireConnection();
    this.suppressUpdates = true;
    try {
      const res = await withTimeout(
        (signal) =>
          conn.agent.request(
            AGENT_METHODS.session_load,
            {
              sessionId,
              cwd: cwd ?? this.options.cwd ?? process.cwd(),
              mcpServers: this.resolveMcpServers(),
            },
            { cancellationSignal: signal },
          ),
        this.getSessionOpTimeoutMs(),
        "ACP session/load",
      );
      this.activeSessionId = sessionId;
      this.heldSessions.add(sessionId);
      if (res && typeof res === "object") {
        if ("modes" in res && res.modes !== undefined) {
          this.modeState = res.modes ?? null;
        }
        if ("configOptions" in res && res.configOptions !== undefined) {
          this.configOptions = res.configOptions ?? [];
        }
      }
    } finally {
      this.suppressUpdates = false;
    }
  }

  async forkSession(sessionId?: SessionId, cwd?: string): Promise<SessionId> {
    await this.connect();
    const sourceSessionId = sessionId ?? this.activeSessionId;
    if (!sourceSessionId) {
      throw new Error("No active Antigravity session to fork.");
    }
    const conn = this.requireConnection();
    type ForkResult = {
      sessionId?: SessionId;
      modes?: SessionModeState | null;
      configOptions?: SessionConfigOption[] | null;
    };
    const res = await withTimeout(
      (signal) =>
        conn.agent.request<ForkResult>(
          "session/fork",
          {
            sessionId: sourceSessionId,
            cwd: cwd ?? this.options.cwd ?? process.cwd(),
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/fork",
    );
    if (!res?.sessionId) {
      throw new Error("ACP session/fork returned no sessionId");
    }
    this.activeSessionId = res.sessionId;
    this.heldSessions.add(res.sessionId);
    if (res.modes !== undefined) {
      this.modeState = res.modes ?? null;
    }
    if (res.configOptions !== undefined) {
      this.configOptions = res.configOptions ?? [];
    }
    return res.sessionId;
  }

  async listSessions(cwd?: string): Promise<ListSessionsResponse> {
    await this.connect();
    const conn = this.requireConnection();
    return withTimeout(
      (signal) =>
        conn.agent.request(
          AGENT_METHODS.session_list,
          {
            cwd: cwd ?? this.options.cwd ?? process.cwd(),
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/list",
    );
  }

  async setMode(modeId: string, sessionId?: SessionId): Promise<void> {
    const targetSessionId = sessionId ?? (await this.ensureSession());
    const conn = this.requireConnection();
    await withTimeout(
      (signal) =>
        conn.agent.request(
          AGENT_METHODS.session_set_mode,
          {
            sessionId: targetSessionId,
            modeId,
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/set_mode",
    );
    if (this.modeState) {
      this.modeState = { ...this.modeState, currentModeId: modeId };
    } else {
      this.modeState = { currentModeId: modeId, availableModes: [] };
    }
  }

  async setConfigOption(
    configId: string,
    value: string,
    sessionId?: SessionId,
  ): Promise<SessionConfigOption[]> {
    const targetSessionId = sessionId ?? (await this.ensureSession());
    const conn = this.requireConnection();
    const res = await withTimeout(
      (signal) =>
        conn.agent.request(
          AGENT_METHODS.session_set_config_option,
          {
            sessionId: targetSessionId,
            configId,
            value,
          },
          { cancellationSignal: signal },
        ),
      this.getSessionOpTimeoutMs(),
      "ACP session/set_config_option",
    );
    this.configOptions = res.configOptions;
    return res.configOptions;
  }

  async cancel(sessionId?: SessionId): Promise<void> {
    const targetSessionId = sessionId ?? this.activeSessionId;
    this.drainPendingPermissions();
    if (!targetSessionId || !this.isConnected) {
      return;
    }
    const conn = this.requireConnection();
    await conn.agent.notify(AGENT_METHODS.session_cancel, {
      sessionId: targetSessionId,
    });
  }

  async closeSession(sessionId?: SessionId): Promise<void> {
    const targetSessionId = sessionId ?? this.activeSessionId;
    if (!targetSessionId) {
      return;
    }
    if (this.isConnected) {
      const conn = this.requireConnection();
      try {
        await withTimeout(
          (signal) =>
            conn.agent.request(
              AGENT_METHODS.session_close,
              {
                sessionId: targetSessionId,
              },
              { cancellationSignal: signal },
            ),
          this.getSessionOpTimeoutMs(),
          "ACP session/close",
        );
      } catch {
        // Closing a session may fail if the server already dropped it; ignore cleanly.
      }
    }
    this.heldSessions.delete(targetSessionId);
    if (this.activeSessionId === targetSessionId) {
      this.activeSessionId = null;
      this.modeState = null;
      this.configOptions = [];
    }
  }

  /**
   * Sends a prompt turn to Antigravity and collects streamed text, thoughts, tool calls,
   * native file diffs, plans, notices, and exact usage when reported by `agy acp`.
   */
  async prompt(text: string, options: PromptTurnOptions = {}): Promise<PromptTurnResult> {
    const sessionId = options.sessionId ?? (await this.ensureSession(options.cwd));
    const conn = this.requireConnection();

    const collector: TurnCollector = {
      sessionId,
      textChunks: [],
      thoughtChunks: [],
      toolCalls: new Map(),
      plan: [],
      subagents: new Map(),
      notices: [],
      onProgress: options.onProgress,
    };

    let set = this.collectors.get(sessionId);
    if (!set) {
      set = new Set();
      this.collectors.set(sessionId, set);
    }
    set.add(collector);

    const onAbort = () => {
      void this.cancel(sessionId);
    };
    if (options.signal) {
      if (options.signal.aborted) {
        void this.cancel(sessionId);
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const promptBlocks: ContentBlock[] = [
      { type: "text", text },
      ...(options.extraBlocks ?? []),
    ];

    try {
      const rawResponse: PromptResponse = await conn.agent.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId,
          prompt: promptBlocks,
        },
        options.signal ? { cancellationSignal: options.signal } : undefined,
      );

      const finalText = collector.textChunks.join("");
      if (!collector.quotaNotice && isQuotaNotice(finalText)) {
        collector.quotaNotice = finalText.trim().slice(0, 300);
      }

      const toolCalls = Array.from(collector.toolCalls.values());
      const diffs = toolCalls.flatMap((tc) => tc.diffs);

      return {
        sessionId,
        stopReason: rawResponse.stopReason,
        text: finalText,
        thoughts: collector.thoughtChunks.join(""),
        toolCalls,
        diffs,
        plan: collector.plan,
        subagents: Array.from(collector.subagents.values()),
        notices: collector.notices,
        quotaNotice: collector.quotaNotice,
        usage: extractUsage(rawResponse),
        rawResponse,
      };
    } catch (error) {
      // If a quiet reused session fails before any output arrived, drop it from heldSessions
      // so the next attempt can re-load or recreate it cleanly.
      if (
        collector.textChunks.length === 0 &&
        collector.toolCalls.size === 0 &&
        !options.signal?.aborted
      ) {
        this.heldSessions.delete(sessionId);
      }
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      set.delete(collector);
      if (set.size === 0) {
        this.collectors.delete(sessionId);
      }
    }
  }

  private async handlePermissionRequest(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (this.permissionPolicy !== "ask") {
      // If the server sent a non-approval interactive choice with no allow_* option,
      // route it to the interactive handler instead of silently cancelling it.
      const hasAllowOption = request.options.some(
        (opt) => opt.kind === "allow_once" || opt.kind === "allow_always",
      );
      if (this.permissionPolicy === "deny" || hasAllowOption || !this.permissionHandler) {
        return resolvePermissionByPolicy(request.options, this.permissionPolicy);
      }
    }

    // Reuse prior `allow_always` / `reject_always` decision for identical tool calls on this connection.
    const memKey = permissionMemoryKey(request);
    const rememberedKind = this.permissionMemory.get(memKey);
    if (rememberedKind) {
      const matched = request.options.find((opt) => opt.kind === rememberedKind);
      if (matched) {
        return { outcome: { outcome: "selected", optionId: matched.optionId } };
      }
    }

    if (!this.permissionHandler) {
      return resolvePermissionByPolicy(request.options, "deny");
    }

    const timeoutMs = this.options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    const controller = new AbortController();
    const cancelPending = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("Permission request cancelled"));
      }
    };
    this.pendingPermissions.add(cancelPending);

    const timer = setTimeout(() => {
      controller.abort(new Error(`Permission request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    try {
      const response = await this.permissionHandler(request, controller.signal);
      if (controller.signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }

      const outcome = response.outcome;
      if (outcome.outcome === "selected") {
        const chosen = request.options.find((opt) => opt.optionId === outcome.optionId);
        if (!chosen) {
          // Validate optionId against server options; fail closed on invalid selection.
          return resolvePermissionByPolicy(request.options, "deny");
        }
        if (chosen.kind === "allow_always" || chosen.kind === "reject_always") {
          this.permissionMemory.set(memKey, chosen.kind);
        }
        return response;
      }

      return response;
    } catch {
      // Fail closed if the UI handler throws or disconnects.
      return resolvePermissionByPolicy(request.options, "deny");
    } finally {
      clearTimeout(timer);
      this.pendingPermissions.delete(cancelPending);
    }
  }

  private async handleElicitationRequest(
    request: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!this.elicitationHandler) {
      return { action: "decline" };
    }

    const timeoutMs = this.options.elicitationTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    const controller = new AbortController();
    const cancelPending = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("Elicitation request cancelled"));
      }
    };

    const elicitationId =
      request.mode === "url" && "elicitationId" in request && typeof request.elicitationId === "string"
        ? request.elicitationId
        : undefined;

    if (elicitationId) {
      this.pendingElicitations.set(elicitationId, cancelPending);
    } else {
      this.anonymousElicitations.add(cancelPending);
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`Elicitation request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    try {
      const response = await this.elicitationHandler(request, controller.signal);
      if (controller.signal.aborted) {
        return { action: "cancel" };
      }
      return response;
    } catch {
      return { action: "cancel" };
    } finally {
      clearTimeout(timer);
      if (elicitationId) {
        this.pendingElicitations.delete(elicitationId);
      } else {
        this.anonymousElicitations.delete(cancelPending);
      }
    }
  }

  private handleSessionUpdate(sessionId: SessionId, update: SessionUpdate): void {
    // Keep client-level metadata synchronized with server updates.
    if (update.sessionUpdate === "current_mode_update") {
      if (this.modeState) {
        this.modeState = { ...this.modeState, currentModeId: update.currentModeId };
      } else {
        this.modeState = { currentModeId: update.currentModeId, availableModes: [] };
      }
    } else if (update.sessionUpdate === "config_option_update") {
      this.configOptions = update.configOptions;
    } else if (update.sessionUpdate === "available_commands_update") {
      this.availableCommands = [...update.availableCommands];
    } else if (update.sessionUpdate === "subagent_update") {
      const existing = this.subagents.get(update.sessionId);
      const stateKind =
        update.state && typeof update.state === "object" && "state" in update.state
          ? String((update.state as { state?: unknown }).state ?? "")
          : existing?.state;
      const tracked: TrackedSubagent = {
        sessionId: update.sessionId,
        parentSessionId: existing?.parentSessionId ?? sessionId,
        title:
          update.title === undefined
            ? existing?.title
            : (update.title ?? undefined),
        description:
          update.description === undefined
            ? existing?.description
            : (update.description ?? undefined),
        state: stateKind || existing?.state,
        lastActivity: existing?.lastActivity,
      };
      this.subagents.set(update.sessionId, tracked);
    }

    this.options.onSessionUpdate?.(sessionId, update);

    // Route child-subagent updates to the parent session's active turn collector as well.
    const subagentRecord = this.subagents.get(sessionId);
    const targetSessionId =
      subagentRecord && !this.collectors.has(sessionId)
        ? subagentRecord.parentSessionId
        : sessionId;

    const activeCollectors = this.collectors.get(targetSessionId);
    if (!activeCollectors || activeCollectors.size === 0) {
      return;
    }

    const isChildEvent = targetSessionId !== sessionId && subagentRecord !== undefined;

    for (const collector of activeCollectors) {
      const progressEvent = isChildEvent
        ? this.applyChildUpdateToCollector(collector, subagentRecord, update)
        : this.applyUpdateToCollector(collector, sessionId, update);
      if (progressEvent) {
        collector.onProgress?.(progressEvent);
      }
    }
  }

  private applyChildUpdateToCollector(
    collector: TurnCollector,
    subagent: TrackedSubagent,
    update: SessionUpdate,
  ): PromptProgressEvent | null {
    let activity = subagent.lastActivity;
    if (update.sessionUpdate === "tool_call") {
      activity = `tool: ${update.title}`;
    } else if (update.sessionUpdate === "tool_call_update" && update.title) {
      activity = `tool: ${update.title} (${update.status ?? "updated"})`;
    } else if (update.sessionUpdate === "agent_message_chunk") {
      const delta = extractTextFromContentBlock(update.content).trim();
      if (delta) activity = delta.slice(0, 80);
    }
    const updated: TrackedSubagent = { ...subagent, lastActivity: activity };
    this.subagents.set(subagent.sessionId, updated);
    collector.subagents.set(subagent.sessionId, updated);
    return {
      type: "subagent_message",
      sessionId: subagent.sessionId,
      subagent: updated,
      delta: activity,
      update,
    };
  }

  private applyUpdateToCollector(
    collector: TurnCollector,
    sessionId: SessionId,
    update: SessionUpdate,
  ): PromptProgressEvent | null {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        // Load replay echo: never treat as live assistant text.
        return null;
      case "agent_message_chunk": {
        const delta = extractTextFromContentBlock(update.content);
        if (delta) {
          collector.textChunks.push(delta);
        }
        return { type: "text", sessionId, delta, update };
      }
      case "agent_thought_chunk": {
        const delta = extractTextFromContentBlock(update.content);
        if (delta) {
          collector.thoughtChunks.push(delta);
        }
        return { type: "thought", sessionId, delta, update };
      }
      case "tool_call": {
        const tracked: TrackedToolCall = {
          toolCallId: update.toolCallId,
          title: update.title,
          name: update.name,
          kind: update.kind,
          status: update.status,
          locations: update.locations?.map((loc) => loc.path) ?? [],
          diffs: extractToolDiffs(update.content),
          outputText: extractToolContentText(update.content),
          rawInput: update.rawInput,
          rawOutput: update.rawOutput,
        };
        collector.toolCalls.set(update.toolCallId, tracked);
        return { type: "tool_call", sessionId, toolCall: tracked, update };
      }
      case "tool_call_update": {
        // Drop legacy approved-echo failure frames (real work executes under another call ID).
        if (
          update.status === "failed" &&
          typeof update.rawOutput === "string" &&
          update.rawOutput.includes("approved but never executed")
        ) {
          return null;
        }
        const existing = collector.toolCalls.get(update.toolCallId) ?? {
          toolCallId: update.toolCallId,
          title: update.title ?? update.name ?? update.toolCallId,
          locations: [],
          diffs: [],
        };
        const newDiffs = extractToolDiffs(update.content);
        const newOutputText = extractToolContentText(update.content);
        const updated: TrackedToolCall = {
          ...existing,
          title: update.title ?? existing.title,
          name: update.name ?? existing.name,
          kind: update.kind ?? existing.kind,
          status: update.status ?? existing.status,
          locations: update.locations
            ? update.locations.map((loc) => loc.path)
            : existing.locations,
          diffs: newDiffs.length > 0 ? [...existing.diffs, ...newDiffs] : existing.diffs,
          outputText: newOutputText ?? existing.outputText,
          rawInput: update.rawInput !== undefined ? update.rawInput : existing.rawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : existing.rawOutput,
        };
        collector.toolCalls.set(update.toolCallId, updated);
        return { type: "tool_call_update", sessionId, toolCall: updated, update };
      }
      case "plan": {
        collector.plan = [...update.entries];
        return { type: "plan", sessionId, plan: collector.plan, update };
      }
      case "plan_update": {
        const p = update.plan;
        if ("entries" in p && Array.isArray(p.entries)) {
          collector.plan = [...p.entries];
          return { type: "plan", sessionId, plan: collector.plan, update };
        }
        if ("content" in p && typeof p.content === "string") {
          return { type: "plan", sessionId, planMarkdown: p.content, update };
        }
        return { type: "plan", sessionId, update };
      }
      case "plan_removed": {
        collector.plan = [];
        return { type: "plan", sessionId, plan: [], update };
      }
      case "available_commands_update": {
        return {
          type: "commands",
          sessionId,
          commands: [...update.availableCommands],
          update,
        };
      }
      case "subagent_update": {
        const tracked = this.subagents.get(update.sessionId);
        if (tracked) {
          collector.subagents.set(tracked.sessionId, tracked);
        }
        return {
          type: "subagent",
          sessionId,
          subagent: tracked,
          update,
        };
      }
      case "current_mode_update": {
        return { type: "mode", sessionId, modeId: update.currentModeId, update };
      }
      case "config_option_update": {
        return { type: "config", sessionId, update };
      }
      case "notice": {
        const message = update.description
          ? `${update.title}: ${update.description}`
          : update.title;
        collector.notices.push(message);
        if (isQuotaNotice(message)) {
          collector.quotaNotice = message;
          return { type: "quota_notice", sessionId, notice: message, update };
        }
        return { type: "notice", sessionId, notice: message, update };
      }
      default:
        return { type: "raw", sessionId, update };
    }
  }

  /**
   * Idempotently closes the active ACP session, connection, and underlying `agy acp` process.
   */
  async dispose(): Promise<void> {
    this.drainPendingPermissions();

    if (this.activeSessionId && this.isConnected) {
      await this.closeSession(this.activeSessionId);
    }

    const conn = this.connection;
    this.connection = null;
    this.initResponse = null;
    this.activeSessionId = null;
    this.modeState = null;
    this.configOptions = [];
    this.availableCommands = [];
    this.subagents.clear();
    this.collectors.clear();
    this.heldSessions.clear();
    this.permissionMemory.clear();

    if (conn) {
      try {
        conn.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }

    const proc = this.process;
    this.process = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      await terminateChildProcess(proc);
    }
  }
}

async function terminateChildProcess(proc: SpawnedAgyProcess): Promise<void> {
  const signalProcess = (sig: NodeJS.Signals) => {
    try {
      if (proc.pid && process.platform !== "win32") {
        process.kill(-proc.pid, sig);
      } else {
        proc.kill(sig);
      }
    } catch {
      try {
        proc.kill(sig);
      } catch {
        // Process already exited.
      }
    }
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(killTimer);
        resolve();
      }
    };

    proc.once("exit", finish);
    proc.once("error", finish);

    const killTimer = setTimeout(() => {
      if (proc.exitCode === null) {
        signalProcess("SIGKILL");
      }
      finish();
    }, 1500);
    killTimer.unref();

    signalProcess("SIGTERM");
  });
}
