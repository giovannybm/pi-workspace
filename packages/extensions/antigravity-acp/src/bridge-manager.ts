import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  AntigravityAcpClient,
  parseSafeBoolean,
  resolvePermissionByPolicy,
  type AvailableCommand,
  type ClientStatusSnapshot,
  type ContentBlock,
  type PermissionPolicy,
  type PromptProgressEvent,
  type PromptTurnResult,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@pi-workspace/acp-client";
import {
  loadBridgeConfig,
  parsePermissionPolicy,
  saveBridgeConfig,
  type GlobalBridgeConfig,
} from "./config.js";
import { withDialogLock } from "./dialog-lock.js";
import { promptElicitationInPi } from "./elicitation-ui.js";
import { formatPermissionPromptTitle } from "./formatters.js";
import {
  resolvePiMcpServersForAcp,
  type ResolvePiMcpResult,
} from "./mcp-bridge.js";

export const BRIDGE_STATE_ENTRY_TYPE = "antigravity-acp-state";
export const BRIDGE_STATUS_KEY = "antigravity-acp";
export const BRIDGE_WIDGET_KEY = "antigravity-acp-progress";

export interface PersistedBridgeState {
  sessionId?: string | null;
  permissionPolicy?: PermissionPolicy;
  modeId?: string | null;
  attached?: boolean;
}

export interface RunPromptOptions {
  prompt: string;
  cwd?: string;
  newSession?: boolean;
  mode?: string;
  model?: string;
  thoughtLevel?: string;
  extraBlocks?: ContentBlock[];
  signal?: AbortSignal;
  onProgress?: (event: PromptProgressEvent) => void;
}

/**
 * Manages the session-scoped `AntigravityAcpClient` inside Pi, wiring UI dialogs,
 * footer status, global + session state persistence, and serialized turn execution.
 */
export class AntigravityBridgeManager {
  private readonly pi: ExtensionAPI;
  private client: AntigravityAcpClient | null = null;
  private activeCtx: ExtensionContext | null = null;
  private savedSessionId: string | null = null;
  private globalConfig: GlobalBridgeConfig;
  private permissionPolicy: PermissionPolicy;
  private defaultMode: string;
  private agentName: string | null;
  private attached = false;
  private busy = false;
  private activeTurnAbort: AbortController | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastAppliedModel: string | null = null;
  private lastAppliedThoughtLevel: string | null = null;
  private lastAppliedMode: string | null = null;
  private providerTurnCount = 0;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
    this.globalConfig = loadBridgeConfig();
    this.permissionPolicy = this.globalConfig.permissionPolicy;
    this.defaultMode = this.globalConfig.defaultMode;
    this.agentName = this.globalConfig.agent;
  }

  get isAttached(): boolean {
    return this.attached;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get persistedSessionId(): string | null {
    return this.savedSessionId;
  }

  get configuredMode(): string {
    return this.defaultMode;
  }

  get configuredAgent(): string | null {
    return this.agentName;
  }

  get inheritPiMcp(): boolean {
    return this.globalConfig.inheritPiMcp;
  }

  inspectInheritedMcp(ctx?: ExtensionContext): ResolvePiMcpResult {
    const targetCtx = ctx ?? this.activeCtx;
    const cwd = targetCtx?.cwd ?? process.cwd();
    const isProjectTrusted = targetCtx?.isProjectTrusted?.() ?? false;
    return resolvePiMcpServersForAcp({
      pi: this.pi,
      cwd,
      isProjectTrusted,
    });
  }

  async setInheritPiMcp(ctx: ExtensionContext, enabled: boolean): Promise<void> {
    this.activeCtx = ctx;
    this.globalConfig = saveBridgeConfig({ inheritPiMcp: enabled });
    // Close active ACP session so the next turn re-opens with the updated mcpServers list.
    await this.closeSession(ctx);
  }

  getAvailableCommands(): AvailableCommand[] {
    return this.client?.getAvailableCommands() ?? [];
  }

  get hasActiveSession(): boolean {
    return this.client?.sessionId !== null && this.client?.sessionId !== undefined;
  }

  get completedProviderTurns(): number {
    return this.providerTurnCount;
  }

  markProviderTurnCompleted(): void {
    this.providerTurnCount += 1;
  }

  getCommand(): string {
    const binFlag = this.pi.getFlag("agy-bin");
    return (
      (typeof binFlag === "string" && binFlag.trim()) ||
      process.env.AGY_BIN ||
      "agy"
    );
  }

  bindContext(ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    this.refreshStatusBar(ctx);
  }

  restoreFromSession(ctx: ExtensionContext): void {
    this.activeCtx = ctx;
    const flagPolicy = this.pi.getFlag("agy-permissions");
    if (typeof flagPolicy === "string") {
      this.permissionPolicy = parsePermissionPolicy(flagPolicy, this.permissionPolicy);
    }

    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === BRIDGE_STATE_ENTRY_TYPE) {
        const data = entry.data as PersistedBridgeState | undefined;
        if (!data || typeof data !== "object") continue;
        if (data.sessionId !== undefined) {
          this.savedSessionId = data.sessionId ?? null;
        }
        if (data.permissionPolicy) {
          this.permissionPolicy = parsePermissionPolicy(
            data.permissionPolicy,
            this.permissionPolicy,
          );
        }
        if (typeof data.attached === "boolean") {
          this.attached = data.attached;
        }
      }
    }

    this.client?.setPermissionPolicy(this.permissionPolicy);
    this.refreshStatusBar(ctx);
  }

  private persistState(extra: Partial<PersistedBridgeState> = {}): void {
    const payload: PersistedBridgeState = {
      sessionId: this.client?.sessionId ?? this.savedSessionId,
      permissionPolicy: this.permissionPolicy,
      modeId: this.client?.getStatus().currentModeId ?? null,
      attached: this.attached,
      ...extra,
    };
    this.pi.appendEntry(BRIDGE_STATE_ENTRY_TYPE, payload);
  }

  setAttached(attached: boolean, ctx: ExtensionContext): void {
    this.attached = attached;
    this.persistState({ attached });
    this.refreshStatusBar(ctx);
  }

  setPermissionPolicy(policy: PermissionPolicy, ctx: ExtensionContext): void {
    this.permissionPolicy = policy;
    this.client?.setPermissionPolicy(policy);
    this.globalConfig = saveBridgeConfig({ permissionPolicy: policy });
    this.persistState({ permissionPolicy: policy });
    this.refreshStatusBar(ctx);
  }

  async setAgent(ctx: ExtensionContext, agentName: string | null): Promise<void> {
    this.activeCtx = ctx;
    const cleaned = agentName?.trim() || null;
    this.agentName = cleaned;
    this.globalConfig = saveBridgeConfig({ agent: cleaned });
    // `--agent` is a process-level flag on `agy acp`, so restart cleanly for the next turn.
    await this.dispose();
    this.savedSessionId = null;
    this.persistState({ sessionId: null });
    this.refreshStatusBar(ctx);
  }

  clearPermissionMemory(): void {
    this.client?.clearPermissionMemory();
  }

  getStatus(ctx?: ExtensionContext): ClientStatusSnapshot {
    if (ctx) this.activeCtx = ctx;
    if (this.client) {
      return this.client.getStatus();
    }
    return {
      connected: false,
      pid: null,
      activeSessionId: null,
      heldSessionCount: 0,
      cwd: this.activeCtx?.cwd ?? process.cwd(),
      agentName: this.agentName,
      currentModeId: this.defaultMode,
      availableModes: [],
      availableCommands: [],
      mcpServerNames: this.globalConfig.inheritPiMcp
        ? this.inspectInheritedMcp(this.activeCtx ?? undefined).summaries.map((s) => s.name)
        : [],
      configOptions: [],
      permissionPolicy: this.permissionPolicy,
      rememberedPermissions: 0,
      agentInfo: null,
      agentCapabilities: null,
      recentStderr: [],
    };
  }

  private getOrCreateClient(cwd: string): AntigravityAcpClient {
    if (this.client) {
      return this.client;
    }

    const command = this.getCommand();

    const sandboxFlag = this.pi.getFlag("agy-sandbox");
    const sandbox =
      typeof sandboxFlag === "boolean"
        ? sandboxFlag
        : this.globalConfig.sandbox;

    const dangerouslySkipPermissions =
      process.env.AGY_SKIP_PERMISSIONS !== undefined
        ? parseSafeBoolean(process.env.AGY_SKIP_PERMISSIONS, false)
        : this.permissionPolicy === "allow-always";

    const disableTelemetry = this.globalConfig.disableTelemetry;

    const client = new AntigravityAcpClient({
      command,
      cwd,
      agent: this.agentName ?? undefined,
      sandbox,
      dangerouslySkipPermissions,
      disableTelemetry,
      permissionPolicy: this.permissionPolicy,
      mcpServers: () =>
        this.globalConfig.inheritPiMcp
          ? resolvePiMcpServersForAcp({
              pi: this.pi,
              cwd: this.activeCtx?.cwd ?? cwd,
              isProjectTrusted: this.activeCtx?.isProjectTrusted?.() ?? false,
            }).servers
          : [],
      clientInfo: {
        name: "pi-antigravity-acp",
        version: "0.3.0",
      },
      onPermissionRequest: (req, signal) => this.handleInteractivePermission(req, signal),
      onElicitationRequest: (req, signal) =>
        promptElicitationInPi(this.activeCtx, req, signal),
    });

    this.client = client;
    return client;
  }

  private async handleInteractivePermission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const ctx = this.activeCtx;
    if (!ctx || !ctx.hasUI) {
      // Fail closed in headless / print / non-interactive mode.
      return resolvePermissionByPolicy(request.options, "deny");
    }

    return await withDialogLock(async (): Promise<RequestPermissionResponse> => {
      if (signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }

      const title = formatPermissionPromptTitle(request);
      const isQuestionOnly = !request.options.some(
        (opt) => opt.kind === "allow_once" || opt.kind === "allow_always",
      );
      const labels = request.options.map((opt) =>
        isQuestionOnly ? opt.name : `${opt.name} (${opt.kind})`,
      );
      const selectedLabel = await ctx.ui.select(title, labels, {
        blockedKind: isQuestionOnly ? "question" : "permission",
        signal,
      });

      if (!selectedLabel || signal.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }

      const idx = labels.indexOf(selectedLabel);
      const option = idx >= 0 ? request.options[idx] : undefined;
      if (!option) {
        return resolvePermissionByPolicy(request.options, "deny");
      }

      return { outcome: { outcome: "selected", optionId: option.optionId } };
    });
  }

  async ensureConnectedAndSession(ctx?: ExtensionContext, cwd?: string): Promise<string> {
    if (ctx) this.activeCtx = ctx;
    const targetCwd = cwd ?? ctx?.cwd ?? this.activeCtx?.cwd ?? process.cwd();
    const client = this.getOrCreateClient(targetCwd);
    await client.connect();

    if (client.sessionId) {
      return client.sessionId;
    }

    if (this.savedSessionId) {
      try {
        await client.loadSession(this.savedSessionId, targetCwd);
        if (this.activeCtx) this.refreshStatusBar(this.activeCtx);
        return this.savedSessionId;
      } catch {
        // Persisted session may no longer exist on disk; fall through to create a fresh session.
        this.savedSessionId = null;
      }
    }

    const created = await client.newSession(targetCwd);
    this.savedSessionId = created.sessionId;
    this.lastAppliedModel = null;
    this.lastAppliedThoughtLevel = null;
    this.lastAppliedMode = null;
    if (this.defaultMode && this.defaultMode !== "default") {
      try {
        await client.setMode(this.defaultMode, created.sessionId);
        this.lastAppliedMode = this.defaultMode;
      } catch {
        // Mode may not be supported on older agy builds; keep server default.
      }
    }
    this.persistState({ sessionId: created.sessionId });
    if (this.activeCtx) this.refreshStatusBar(this.activeCtx);
    return created.sessionId;
  }

  /**
   * Serializes prompt turns so concurrent Pi tool calls or commands never corrupt ACP state.
   */
  async runPrompt(
    ctx: ExtensionContext | undefined,
    options: RunPromptOptions,
  ): Promise<PromptTurnResult> {
    const task = this.queue.then(() => this.executePromptTurn(ctx, options));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async executePromptTurn(
    ctx: ExtensionContext | undefined,
    options: RunPromptOptions,
  ): Promise<PromptTurnResult> {
    if (ctx) this.activeCtx = ctx;
    const targetCwd = options.cwd ?? ctx?.cwd ?? this.activeCtx?.cwd ?? process.cwd();
    const client = this.getOrCreateClient(targetCwd);

    const turnController = new AbortController();
    this.activeTurnAbort = turnController;
    const forwardAbort = () => turnController.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        turnController.abort();
      } else {
        options.signal.addEventListener("abort", forwardAbort, { once: true });
      }
    }

    this.busy = true;
    if (this.activeCtx) this.refreshStatusBar(this.activeCtx);

    try {
      await client.connect();

      let sessionId: string;
      if (options.newSession) {
        const created = await client.newSession(targetCwd);
        sessionId = created.sessionId;
        this.savedSessionId = sessionId;
        this.lastAppliedModel = null;
        this.lastAppliedThoughtLevel = null;
        this.providerTurnCount = 0;
        this.persistState({ sessionId });
      } else {
        sessionId = await this.ensureConnectedAndSession(ctx, targetCwd);
      }

      if (options.mode && options.mode !== this.lastAppliedMode) {
        await client.setMode(options.mode, sessionId);
        this.lastAppliedMode = options.mode;
      }
      if (options.model && options.model !== this.lastAppliedModel) {
        await client.setConfigOption("model", options.model, sessionId);
        this.lastAppliedModel = options.model;
      }
      if (options.thoughtLevel && options.thoughtLevel !== this.lastAppliedThoughtLevel) {
        try {
          await client.setConfigOption("thought_level", options.thoughtLevel, sessionId);
          this.lastAppliedThoughtLevel = options.thoughtLevel;
        } catch {
          // Fixed-effort models (e.g. orchestrator) may reject thought_level; continue gracefully.
        }
      }

      const result = await client.prompt(options.prompt, {
        sessionId,
        cwd: targetCwd,
        extraBlocks: options.extraBlocks,
        signal: turnController.signal,
        onProgress: options.onProgress,
      });

      this.savedSessionId = result.sessionId;
      this.persistState({ sessionId: result.sessionId });
      return result;
    } finally {
      options.signal?.removeEventListener("abort", forwardAbort);
      if (this.activeTurnAbort === turnController) {
        this.activeTurnAbort = null;
      }
      this.busy = false;
      if (this.activeCtx) this.refreshStatusBar(this.activeCtx);
    }
  }

  async newSession(ctx: ExtensionContext, cwd?: string): Promise<string> {
    this.activeCtx = ctx;
    const targetCwd = cwd ?? ctx.cwd;
    const client = this.getOrCreateClient(targetCwd);
    const res = await client.newSession(targetCwd);
    this.savedSessionId = res.sessionId;
    this.persistState({ sessionId: res.sessionId });
    this.refreshStatusBar(ctx);
    return res.sessionId;
  }

  async resumeSession(ctx: ExtensionContext, sessionId: string): Promise<void> {
    this.activeCtx = ctx;
    const client = this.getOrCreateClient(ctx.cwd);
    await client.resumeSession(sessionId, ctx.cwd);
    this.savedSessionId = sessionId;
    this.persistState({ sessionId });
    this.refreshStatusBar(ctx);
  }

  async loadSession(ctx: ExtensionContext, sessionId: string): Promise<void> {
    this.activeCtx = ctx;
    const client = this.getOrCreateClient(ctx.cwd);
    await client.loadSession(sessionId, ctx.cwd);
    this.savedSessionId = sessionId;
    this.persistState({ sessionId });
    this.refreshStatusBar(ctx);
  }

  async forkSession(ctx: ExtensionContext): Promise<string> {
    this.activeCtx = ctx;
    const client = this.getOrCreateClient(ctx.cwd);
    await this.ensureConnectedAndSession(ctx);
    const forkedId = await client.forkSession(undefined, ctx.cwd);
    this.savedSessionId = forkedId;
    this.persistState({ sessionId: forkedId });
    this.refreshStatusBar(ctx);
    return forkedId;
  }

  async listSessions(ctx: ExtensionContext) {
    this.activeCtx = ctx;
    const client = this.getOrCreateClient(ctx.cwd);
    return client.listSessions(ctx.cwd);
  }

  async setMode(ctx: ExtensionContext, modeId: string): Promise<void> {
    this.activeCtx = ctx;
    this.defaultMode = modeId;
    this.globalConfig = saveBridgeConfig({ defaultMode: modeId });
    const sessionId = await this.ensureConnectedAndSession(ctx);
    await this.client!.setMode(modeId, sessionId);
    this.lastAppliedMode = modeId;
    this.persistState({ modeId });
    this.refreshStatusBar(ctx);
  }

  async setConfigOption(ctx: ExtensionContext, configId: string, value: string) {
    this.activeCtx = ctx;
    const sessionId = await this.ensureConnectedAndSession(ctx);
    const updated = await this.client!.setConfigOption(configId, value, sessionId);
    this.refreshStatusBar(ctx);
    return updated;
  }

  async cancel(ctx?: ExtensionContext): Promise<void> {
    if (ctx) this.activeCtx = ctx;
    this.activeTurnAbort?.abort();
    await this.client?.cancel();
    if (this.activeCtx) {
      this.refreshStatusBar(this.activeCtx);
    }
  }

  async closeSession(ctx?: ExtensionContext): Promise<void> {
    if (ctx) this.activeCtx = ctx;
    await this.client?.closeSession();
    this.savedSessionId = null;
    this.persistState({ sessionId: null });
    if (this.activeCtx) {
      this.refreshStatusBar(this.activeCtx);
    }
  }

  async reset(ctx?: ExtensionContext): Promise<void> {
    if (ctx) this.activeCtx = ctx;
    await this.dispose();
    this.savedSessionId = null;
    this.persistState({ sessionId: null });
    if (this.activeCtx) {
      this.refreshStatusBar(this.activeCtx);
    }
  }

  refreshStatusBar(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    if (!this.attached && !this.client?.isConnected && !this.busy) {
      ctx.ui.setStatus(BRIDGE_STATUS_KEY, undefined);
      return;
    }

    const parts: string[] = ["AGY"];
    if (this.attached) parts.push("ATTACHED");
    if (this.busy) parts.push("running…");
    const mode = this.client?.getStatus().currentModeId;
    if (mode) parts.push(mode);
    const sid = this.client?.sessionId ?? this.savedSessionId;
    if (sid) parts.push(sid.slice(0, 8));

    ctx.ui.setStatus(BRIDGE_STATUS_KEY, parts.join(" · "));
  }

  async dispose(): Promise<void> {
    this.activeTurnAbort?.abort();
    this.activeTurnAbort = null;
    const client = this.client;
    this.client = null;
    this.busy = false;
    this.lastAppliedModel = null;
    this.lastAppliedThoughtLevel = null;
    this.lastAppliedMode = null;
    this.providerTurnCount = 0;
    if (client) {
      await client.dispose();
    }
    if (this.activeCtx?.hasUI) {
      this.activeCtx.ui.setStatus(BRIDGE_STATUS_KEY, undefined);
      this.activeCtx.ui.setWidget(BRIDGE_WIDGET_KEY, undefined);
    }
  }
}
