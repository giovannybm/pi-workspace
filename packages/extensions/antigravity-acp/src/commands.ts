import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { PermissionPolicy } from "@pi-workspace/acp-client";
import {
  BRIDGE_WIDGET_KEY,
  type AntigravityBridgeManager,
} from "./bridge-manager.js";
import {
  extractSelectOptions,
  formatStatusReport,
  formatTurnResult,
} from "./formatters.js";

const PERMISSION_CHOICES = [
  "ask",
  "allow-once",
  "allow-always",
  "deny",
  "clear-memory",
] as const;

const SESSION_SUBCOMMANDS = ["new", "list", "resume", "load", "fork", "close"] as const;

function completeFromList(
  items: readonly string[],
  prefix: string,
): AutocompleteItem[] | null {
  const lower = prefix.trim().toLowerCase();
  const matched = items
    .filter((item) => item.toLowerCase().startsWith(lower))
    .map((item) => ({ value: item, label: item }));
  return matched.length > 0 ? matched : null;
}

/**
 * Shared helper that runs a prompt against Antigravity ACP, renders live progress
 * in a Pi widget, and records the reply in the session transcript without triggering Pi's LLM.
 */
export async function runInteractiveAgyPrompt(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
  ctx: ExtensionContext,
  prompt: string,
): Promise<void> {
  const trimmed = prompt.trim();
  if (!trimmed) {
    ctx.ui.notify("Usage: /agy <prompt>", "warning");
    return;
  }

  let streamed = "";
  let statusLine = "Connecting to Antigravity ACP…";

  const updateWidget = () => {
    if (!ctx.hasUI) return;
    const previewLines = streamed
      ? streamed.trim().split("\n").slice(-6)
      : [];
    ctx.ui.setWidget(BRIDGE_WIDGET_KEY, [
      `Antigravity ACP — ${statusLine}`,
      ...previewLines,
    ]);
  };

  updateWidget();

  try {
    const result = await manager.runPrompt(ctx, {
      prompt: trimmed,
      onProgress: (event) => {
        if (event.type === "text" && event.delta) {
          streamed += event.delta;
          statusLine = "Streaming…";
          updateWidget();
        } else if (event.type === "thought") {
          statusLine = "Thinking…";
          updateWidget();
        } else if (event.type === "tool_call" && event.toolCall) {
          statusLine = `Tool: ${event.toolCall.title}`;
          updateWidget();
        } else if (event.type === "tool_call_update" && event.toolCall) {
          statusLine = `Tool ${event.toolCall.title}: ${event.toolCall.status ?? "updated"}`;
          updateWidget();
        } else if (event.type === "quota_notice" && event.notice) {
          ctx.ui.notify(`Antigravity quota notice: ${event.notice}`, "warning");
        }
      },
    });

    if (ctx.hasUI) {
      ctx.ui.setWidget(BRIDGE_WIDGET_KEY, undefined);
    }

    const formatted = formatTurnResult(result, { includeDiffs: true });
    pi.sendMessage(
      {
        customType: "antigravity-acp-reply",
        content: formatted,
        display: true,
        details: {
          sessionId: result.sessionId,
          stopReason: result.stopReason,
          toolCount: result.toolCalls.length,
          diffCount: result.diffs.length,
        },
      },
      { triggerTurn: false },
    );

    if (result.quotaNotice) {
      ctx.ui.notify(`Antigravity quota warning: ${result.quotaNotice}`, "warning");
    }
  } catch (error) {
    if (ctx.hasUI) {
      ctx.ui.setWidget(BRIDGE_WIDGET_KEY, undefined);
    }
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Antigravity ACP error: ${message}`, "error");
  }
}

export function registerBridgeCommands(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
): void {
  pi.registerCommand("agy", {
    description: "Send a prompt directly to Google Antigravity via ACP",
    handler: async (args, ctx) => {
      await runInteractiveAgyPrompt(pi, manager, ctx, args);
    },
  });

  pi.registerCommand("agy-attach", {
    description: "Toggle direct relay mode (route Pi prompts straight to Antigravity ACP)",
    handler: async (_args, ctx) => {
      const next = !manager.isAttached;
      manager.setAttached(next, ctx);
      if (next) {
        ctx.ui.notify(
          "Antigravity relay ATTACHED — typed messages now go directly to `agy acp`. Run /agy-attach again to detach.",
          "info",
        );
      } else {
        ctx.ui.notify("Antigravity relay detached — back to native Pi.", "info");
      }
    },
  });

  const statusHandler = async (_args: string, ctx: ExtensionContext) => {
    const report = formatStatusReport(
      manager.getStatus(ctx),
      manager.isAttached,
      manager.persistedSessionId,
    );
    pi.sendMessage(
      {
        customType: "antigravity-acp-status",
        content: `\`\`\`text\n${report}\n\`\`\``,
        display: true,
      },
      { triggerTurn: false },
    );
  };

  pi.registerCommand("agy-status", {
    description: "Show Antigravity ACP bridge connection, session, and config status",
    handler: statusHandler,
  });

  pi.registerCommand("agy-doctor", {
    description: "Alias for /agy-status with ACP diagnostics and redacted stderr tail",
    handler: statusHandler,
  });

  pi.registerCommand("agy-session", {
    description: "Manage Antigravity ACP sessions (new | list | resume <id> | load <id> | fork | close)",
    getArgumentCompletions: (prefix) => completeFromList(SESSION_SUBCOMMANDS, prefix),
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();
      const arg = parts[1];

      try {
        if (sub === "new") {
          const sid = await manager.newSession(ctx);
          ctx.ui.notify(`New Antigravity session: ${sid}`, "info");
          return;
        }
        if (sub === "fork") {
          const sid = await manager.forkSession(ctx);
          ctx.ui.notify(`Forked Antigravity session -> ${sid}`, "info");
          return;
        }
        if (sub === "close") {
          await manager.closeSession(ctx);
          ctx.ui.notify("Closed active Antigravity session.", "info");
          return;
        }
        if (sub === "resume" && arg) {
          await manager.resumeSession(ctx, arg);
          ctx.ui.notify(`Resumed Antigravity session: ${arg}`, "info");
          return;
        }
        if (sub === "load" && arg) {
          await manager.loadSession(ctx, arg);
          ctx.ui.notify(`Loaded Antigravity session: ${arg}`, "info");
          return;
        }

        // Default or `list`: list sessions and let user pick one interactively when UI is present.
        const listed = await manager.listSessions(ctx);
        if (listed.sessions.length === 0) {
          ctx.ui.notify("No Antigravity ACP sessions found for this workspace.", "info");
          return;
        }
        if (ctx.hasUI) {
          const labels = listed.sessions.map(
            (s) => `${s.sessionId.slice(0, 12)} — ${s.title || s.cwd}`,
          );
          const picked = await ctx.ui.select("Select Antigravity ACP session to resume:", labels);
          if (!picked) return;
          const idx = labels.indexOf(picked);
          const target = idx >= 0 ? listed.sessions[idx] : undefined;
          if (target) {
            await manager.resumeSession(ctx, target.sessionId);
            ctx.ui.notify(`Resumed Antigravity session: ${target.sessionId}`, "info");
          }
          return;
        }

        const summary = listed.sessions
          .map((s) => `- ${s.sessionId}${s.title ? ` (${s.title})` : ""}`)
          .join("\n");
        pi.sendMessage(
          {
            customType: "antigravity-acp-status",
            content: summary,
            display: true,
          },
          { triggerTurn: false },
        );
      } catch (error) {
        ctx.ui.notify(
          `Antigravity session error: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-mode", {
    description: "Switch Antigravity ACP session mode",
    handler: async (args, ctx) => {
      try {
        await manager.ensureConnectedAndSession(ctx);
        const status = manager.getStatus(ctx);
        let targetMode = args.trim();

        if (!targetMode) {
          if (!ctx.hasUI || status.availableModes.length === 0) {
            ctx.ui.notify(
              `Current mode: ${status.currentModeId ?? "unknown"}. Usage: /agy-mode <modeId>`,
              "info",
            );
            return;
          }
          const labels = status.availableModes.map(
            (m) => `${m.id} — ${m.name}${m.description ? ` (${m.description})` : ""}`,
          );
          const picked = await ctx.ui.select("Select Antigravity mode:", labels);
          if (!picked) return;
          const idx = labels.indexOf(picked);
          targetMode = status.availableModes[idx]?.id ?? "";
        }

        if (!targetMode) return;
        await manager.setMode(ctx, targetMode);
        ctx.ui.notify(`Antigravity mode switched to '${targetMode}'.`, "info");
      } catch (error) {
        ctx.ui.notify(
          `Failed to set mode: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-model", {
    description: "Switch Antigravity ACP model live via session/set_config_option",
    handler: async (args, ctx) => {
      try {
        await manager.ensureConnectedAndSession(ctx);
        const status = manager.getStatus(ctx);
        const modelConfig = extractSelectOptions(status.configOptions, "model");
        let targetModel = args.trim();

        if (!targetModel) {
          if (!ctx.hasUI || !modelConfig || modelConfig.values.length === 0) {
            ctx.ui.notify(
              `Current model: ${modelConfig?.currentValue ?? "server default"}. Usage: /agy-model <modelId>`,
              "info",
            );
            return;
          }
          const labels = modelConfig.values.map(
            (opt) =>
              `${opt.value === modelConfig.currentValue ? "* " : "  "}${opt.name} (${opt.value})`,
          );
          const picked = await ctx.ui.select("Select Antigravity model:", labels);
          if (!picked) return;
          const idx = labels.indexOf(picked);
          targetModel = modelConfig.values[idx]?.value ?? "";
        }

        if (!targetModel) return;
        await manager.setConfigOption(ctx, "model", targetModel);
        ctx.ui.notify(`Antigravity model switched to '${targetModel}'.`, "info");
      } catch (error) {
        ctx.ui.notify(
          `Failed to set model: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-permissions", {
    description: "Configure Antigravity ACP permission policy (ask | allow-once | allow-always | deny | clear-memory)",
    getArgumentCompletions: (prefix) => completeFromList(PERMISSION_CHOICES, prefix),
    handler: async (args, ctx) => {
      let choice = args.trim().toLowerCase();
      if (!choice && ctx.hasUI) {
        const picked = await ctx.ui.select("Antigravity permission policy:", [
          ...PERMISSION_CHOICES,
        ]);
        if (!picked) return;
        choice = picked;
      }

      if (choice === "clear-memory") {
        manager.clearPermissionMemory();
        ctx.ui.notify("Cleared remembered Antigravity permission decisions.", "info");
        return;
      }

      if (
        choice === "ask" ||
        choice === "allow-once" ||
        choice === "allow-always" ||
        choice === "deny"
      ) {
        manager.setPermissionPolicy(choice as PermissionPolicy, ctx);
        ctx.ui.notify(`Antigravity permission policy set to '${choice}'.`, "info");
        return;
      }

      ctx.ui.notify(
        `Current policy: ${manager.getStatus(ctx).permissionPolicy}. Options: ${PERMISSION_CHOICES.join(", ")}`,
        "warning",
      );
    },
  });

  pi.registerCommand("agy-mcp", {
    description:
      "Inspect or toggle automatic inheritance of Pi's MCP servers into Antigravity ACP (list | on | off | reload)",
    getArgumentCompletions: (prefix) =>
      completeFromList(["list", "on", "off", "reload"] as const, prefix),
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase() || "list";

      if (sub === "on" || sub === "off") {
        const enabled = sub === "on";
        await manager.setInheritPiMcp(ctx, enabled);
        ctx.ui.notify(
          enabled
            ? "Pi MCP inheritance enabled (active on next Antigravity turn)."
            : "Pi MCP inheritance disabled (active on next Antigravity turn).",
          "info",
        );
        return;
      }

      if (sub === "reload") {
        await manager.closeSession(ctx);
        const inspected = manager.inspectInheritedMcp(ctx);
        ctx.ui.notify(
          `Antigravity session reset. ${inspected.summaries.length} Pi MCP server(s) will attach on next turn.`,
          "info",
        );
        return;
      }

      const inspected = manager.inspectInheritedMcp(ctx);
      const lines: string[] = [
        `Pi MCP Inheritance: ${manager.inheritPiMcp ? "ON" : "OFF"}`,
      ];
      if (inspected.summaries.length === 0) {
        lines.push("  No enabled MCP servers found in Pi (`pi mcp add ...`).");
      } else {
        for (const s of inspected.summaries) {
          lines.push(`  - ${s.name} [${s.transport}] (${s.source}) -> ${s.target}`);
        }
      }
      if (inspected.skipped.length > 0) {
        lines.push("  Skipped:");
        for (const sk of inspected.skipped) {
          lines.push(`    - ${sk.name}: ${sk.reason}`);
        }
      }
      lines.push("  Tip: run `/agy-mcp reload` after running `pi mcp add` or `pi mcp remove`.");

      pi.sendMessage(
        {
          customType: "antigravity-acp-status",
          content: `\`\`\`text\n${lines.join("\n")}\n\`\`\``,
          display: true,
        },
        { triggerTurn: false },
      );
    },
  });

  pi.registerCommand("agy-cancel", {
    description: "Cancel the in-flight Antigravity ACP turn",
    handler: async (_args, ctx) => {
      await manager.cancel(ctx);
      ctx.ui.notify("Cancelled active Antigravity ACP turn.", "info");
    },
  });

  pi.registerCommand("agy-reset", {
    description: "Close the ACP session and restart the Antigravity bridge cleanly",
    handler: async (_args, ctx) => {
      await manager.reset(ctx);
      ctx.ui.notify("Antigravity ACP bridge reset.", "info");
    },
  });
}
