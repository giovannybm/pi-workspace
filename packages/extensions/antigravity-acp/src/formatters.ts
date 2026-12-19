import {
  redactText,
  type ClientStatusSnapshot,
  type PromptTurnResult,
  type RequestPermissionRequest,
  type SessionConfigOption,
} from "@pi-workspace/acp-client";

export interface FormatTurnOptions {
  includeThoughts?: boolean;
  includeDiffs?: boolean;
  maxDiffChars?: number;
}

export function formatTurnResult(
  result: PromptTurnResult,
  options: FormatTurnOptions = {},
): string {
  const sections: string[] = [];

  if (options.includeThoughts && result.thoughts.trim()) {
    sections.push(`<antigravity_thoughts>\n${result.thoughts.trim()}\n</antigravity_thoughts>`);
  }

  if (result.text.trim()) {
    sections.push(result.text.trim());
  } else {
    sections.push(`_(Antigravity completed turn with stopReason: ${result.stopReason} and no text output.)_`);
  }

  if (result.toolCalls.length > 0) {
    const lines = result.toolCalls.map((tc) => {
      const status = tc.status ?? "unknown";
      const kind = tc.kind ? `[${tc.kind}] ` : "";
      const loc = tc.locations.length > 0 ? ` (${tc.locations.join(", ")})` : "";
      return `- ${kind}${tc.title}: ${status}${loc}`;
    });
    sections.push(`### Antigravity Tool Activity\n${lines.join("\n")}`);
  }

  if (options.includeDiffs !== false && result.diffs.length > 0) {
    const maxChars = options.maxDiffChars ?? 4000;
    const diffLines: string[] = [];
    let budget = maxChars;
    for (const diff of result.diffs) {
      const header = `- \`${diff.path}\``;
      const preview = diff.newText.slice(0, Math.min(400, budget));
      budget -= preview.length;
      diffLines.push(header);
      if (budget <= 0) break;
    }
    sections.push(`### Modified Files (ACP Diffs)\n${diffLines.join("\n")}`);
  }

  if (result.subagents.length > 0) {
    const subLines = result.subagents.map((s) => {
      const label = s.title || s.sessionId.slice(0, 8);
      const state = s.state ? ` [${s.state}]` : "";
      const detail = s.lastActivity ? ` — ${s.lastActivity}` : s.description ? ` — ${s.description}` : "";
      return `- ${label}${state}${detail}`;
    });
    sections.push(`### Antigravity Subagents / Swarm Workers\n${subLines.join("\n")}`);
  }

  if (result.plan.length > 0) {
    const planLines = result.plan.map(
      (entry) => `- [${entry.status}] (${entry.priority}) ${entry.content}`,
    );
    sections.push(`### Plan\n${planLines.join("\n")}`);
  }

  if (result.quotaNotice) {
    sections.push(`> **Quota / Rate Limit Notice:** ${result.quotaNotice}`);
  } else if (result.notices.length > 0) {
    sections.push(`> **Notices:** ${result.notices.join(" | ")}`);
  }

  const metaParts = [`session=${result.sessionId}`, `stop=${result.stopReason}`];
  if (result.usage) {
    const u = result.usage;
    const tokens = [
      u.inputTokens !== undefined ? `in=${u.inputTokens}` : null,
      u.outputTokens !== undefined ? `out=${u.outputTokens}` : null,
      u.totalTokens !== undefined ? `total=${u.totalTokens}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    if (tokens) metaParts.push(`usage(${tokens})`);
  }
  sections.push(`---\n_${metaParts.join(" · ")}_`);

  return sections.join("\n\n");
}

export function extractSelectOptions(
  configOptions: SessionConfigOption[],
  configId: string,
): { currentValue?: string; values: Array<{ value: string; name: string; description?: string | null }> } | null {
  const opt = configOptions.find(
    (entry) => entry.id === configId || entry.category === configId,
  );
  if (!opt || opt.type !== "select") return null;

  const values: Array<{ value: string; name: string; description?: string | null }> = [];
  for (const item of opt.options) {
    if ("options" in item && Array.isArray(item.options)) {
      for (const grouped of item.options) {
        values.push({
          value: grouped.value,
          name: `${item.name}: ${grouped.name}`,
          description: grouped.description,
        });
      }
    } else if ("value" in item) {
      values.push({
        value: item.value,
        name: item.name,
        description: item.description,
      });
    }
  }
  return { currentValue: opt.currentValue, values };
}

export function formatStatusReport(
  status: ClientStatusSnapshot,
  attached: boolean,
  savedSessionId: string | null,
): string {
  const lines: string[] = [
    "Antigravity ACP Bridge Status",
    `  Connected:      ${status.connected ? "yes" : "no"}${status.pid ? ` (pid ${status.pid})` : ""}`,
    `  Relay attached: ${attached ? "ON (inputs route directly to Antigravity)" : "off"}`,
    `  Agent:          ${status.agentInfo ? `${status.agentInfo.name} v${status.agentInfo.version}` : "not initialized yet (lazy start)"}`,
    `  Custom agent:   ${status.agentName ?? "(default)"}`,
    `  Session ID:     ${status.activeSessionId ?? (savedSessionId ? `${savedSessionId} (saved, not loaded)` : "none")}`,
    `  Held sessions:  ${status.heldSessionCount}`,
    `  Mode:           ${status.currentModeId ?? "auto"}`,
    `  Permissions:    ${status.permissionPolicy} (${status.rememberedPermissions} remembered)`,
    `  Pi MCPs:        ${status.mcpServerNames.length > 0 ? status.mcpServerNames.join(", ") : "none"}`,
    `  Orch commands:  ${status.availableCommands.length > 0 ? status.availableCommands.map((c) => `/${c.name}`).slice(0, 12).join(", ") : "loaded after first session"}`,
    `  Workspace CWD:  ${status.cwd}`,
  ];

  if (status.availableModes.length > 0) {
    lines.push(
      `  Modes:          ${status.availableModes.map((m) => m.id).join(", ")}`,
    );
  }

  const modelConfig = extractSelectOptions(status.configOptions, "model");
  if (modelConfig?.currentValue) {
    lines.push(`  Model:          ${modelConfig.currentValue}`);
  }

  const thinkingConfig = extractSelectOptions(status.configOptions, "thought_level");
  if (thinkingConfig?.currentValue) {
    lines.push(`  Thought level:  ${thinkingConfig.currentValue}`);
  }

  if (status.recentStderr.length > 0) {
    lines.push("  Recent stderr (redacted):");
    for (const entry of status.recentStderr.slice(-5)) {
      lines.push(`    ${entry}`);
    }
  }

  return lines.join("\n");
}

export function formatPermissionPromptTitle(request: RequestPermissionRequest): string {
  const kind = request.toolCall.kind ? `[${request.toolCall.kind}] ` : "";
  const title =
    request.toolCall.title ?? request.toolCall.name ?? request.toolCall.toolCallId;

  const extra: string[] = [];
  if (request.toolCall.locations && request.toolCall.locations.length > 0) {
    extra.push(request.toolCall.locations.map((l) => l.path).slice(0, 2).join(", "));
  }
  const rawInput = request.toolCall.rawInput;
  if (rawInput && typeof rawInput === "object") {
    const rec = rawInput as Record<string, unknown>;
    const preview =
      typeof rec.command === "string"
        ? rec.command
        : typeof rec.CommandLine === "string"
          ? rec.CommandLine
          : typeof rec.path === "string"
            ? rec.path
            : typeof rec.url === "string"
              ? rec.url
              : undefined;
    if (preview) {
      extra.push(redactText(preview).replace(/\s+/g, " ").trim().slice(0, 90));
    }
  }

  const suffix = extra.length > 0 ? ` — ${extra.join(" | ")}` : "";
  return `Antigravity: ${kind}${title}${suffix}`;
}
