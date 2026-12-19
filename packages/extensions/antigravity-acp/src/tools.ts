import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AntigravityBridgeManager } from "./bridge-manager.js";
import { formatStatusReport, formatTurnResult } from "./formatters.js";

const antigravityPromptSchema = Type.Object({
  prompt: Type.String({
    description: "The task, question, or instruction to send to Google Antigravity via ACP.",
  }),
  newSession: Type.Optional(
    Type.Boolean({
      description: "Start a fresh Antigravity ACP session instead of continuing the active one.",
    }),
  ),
  mode: Type.Optional(
    Type.String({
      description:
        "Optional Antigravity session mode to activate before sending (e.g. 'default', 'auto_edit', 'plan').",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Optional Antigravity model ID to select via session/set_config_option before running.",
    }),
  ),
  includeThoughts: Type.Optional(
    Type.Boolean({
      description: "Include Antigravity's streamed reasoning thoughts in the returned output.",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description: "Optional working directory override when creating a new Antigravity session.",
    }),
  ),
});

const antigravitySessionSchema = Type.Object({
  action: StringEnum([
    "status",
    "list",
    "new",
    "resume",
    "load",
    "fork",
    "set_mode",
    "set_config",
    "cancel",
    "close",
    "reset",
  ] as const),
  sessionId: Type.Optional(
    Type.String({ description: "Target session ID for 'resume' or 'load' actions." }),
  ),
  mode: Type.Optional(
    Type.String({ description: "Target mode ID for 'set_mode'." }),
  ),
  configId: Type.Optional(
    Type.String({
      description: "ACP config option ID for 'set_config' (e.g. 'model', 'thought_level', 'mode').",
    }),
  ),
  configValue: Type.Optional(
    Type.String({ description: "Value to assign for 'set_config'." }),
  ),
});

export function registerBridgeTools(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
): void {
  pi.registerTool({
    name: "antigravity_prompt",
    label: "Antigravity ACP",
    description:
      "Delegate a coding, analysis, or repository task to Google Antigravity over Gemini's Agent Client Protocol (agy acp) with streaming progress updates.",
    promptSnippet:
      "Delegate a task or multi-turn request to Google Antigravity via ACP (`agy acp`).",
    promptGuidelines: [
      "Use antigravity_prompt when the user explicitly asks to consult Antigravity or delegate a self-contained coding/research task to Gemini via ACP.",
      "Keep prompts to antigravity_prompt clear and specific about expected deliverables and file boundaries.",
    ],
    executionMode: "sequential",
    parameters: antigravityPromptSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Cancelled before contacting Antigravity." }],
          details: { cancelled: true },
        };
      }

      let streamedText = "";
      let lastActivity = "Connecting to Antigravity ACP…";
      let toolCount = 0;

      const emitUpdate = () => {
        const preview = streamedText.trim()
          ? streamedText.slice(-1200)
          : lastActivity;
        onUpdate?.({
          content: [{ type: "text", text: preview }],
          details: {
            status: lastActivity,
            toolCount,
            chars: streamedText.length,
          },
        });
      };

      emitUpdate();

      const result = await manager.runPrompt(ctx, {
        prompt: params.prompt,
        cwd: params.cwd,
        newSession: params.newSession,
        mode: params.mode,
        model: params.model,
        signal,
        onProgress: (event) => {
          if (event.type === "text" && event.delta) {
            streamedText += event.delta;
            lastActivity = "Streaming response…";
            emitUpdate();
          } else if (event.type === "thought") {
            lastActivity = "Thinking…";
            emitUpdate();
          } else if (event.type === "tool_call" && event.toolCall) {
            toolCount += 1;
            lastActivity = `Running tool: ${event.toolCall.title}`;
            emitUpdate();
          } else if (event.type === "tool_call_update" && event.toolCall) {
            lastActivity = `Tool ${event.toolCall.title}: ${event.toolCall.status ?? "updated"}`;
            emitUpdate();
          } else if (event.type === "quota_notice" && event.notice) {
            lastActivity = `Quota notice: ${event.notice}`;
            emitUpdate();
          }
        },
      });

      const formatted = formatTurnResult(result, {
        includeThoughts: params.includeThoughts,
        includeDiffs: true,
      });

      return {
        content: [{ type: "text", text: formatted }],
        details: {
          sessionId: result.sessionId,
          stopReason: result.stopReason,
          toolCount: result.toolCalls.length,
          diffCount: result.diffs.length,
          quotaNotice: result.quotaNotice,
          usage: result.usage,
        },
      };
    },
  });

  pi.registerTool({
    name: "antigravity_session",
    label: "Antigravity Session",
    description:
      "Inspect or manage the Google Antigravity ACP bridge session (status, list, new, resume, load, fork, set_mode, set_config, cancel, close, reset).",
    promptSnippet: "Inspect or control the active Google Antigravity ACP session.",
    promptGuidelines: [
      "Use antigravity_session to inspect status, list/resume/fork sessions, or switch mode/model on Antigravity ACP.",
    ],
    executionMode: "sequential",
    parameters: antigravitySessionSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      switch (params.action) {
        case "status": {
          const report = formatStatusReport(
            manager.getStatus(ctx),
            manager.isAttached,
            manager.persistedSessionId,
          );
          return {
            content: [{ type: "text", text: report }],
            details: { action: "status" },
          };
        }
        case "list": {
          const listed = await manager.listSessions(ctx);
          const lines =
            listed.sessions.length === 0
              ? ["No Antigravity ACP sessions found for this workspace."]
              : listed.sessions.map(
                  (s) =>
                    `- ${s.sessionId}${s.title ? ` — ${s.title}` : ""} (${s.cwd})`,
                );
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: { action: "list", count: listed.sessions.length },
          };
        }
        case "new": {
          const sid = await manager.newSession(ctx);
          return {
            content: [{ type: "text", text: `Started new Antigravity ACP session: ${sid}` }],
            details: { action: "new", sessionId: sid },
          };
        }
        case "resume": {
          if (!params.sessionId) {
            throw new Error("sessionId is required for action 'resume'.");
          }
          await manager.resumeSession(ctx, params.sessionId);
          return {
            content: [{ type: "text", text: `Resumed Antigravity ACP session: ${params.sessionId}` }],
            details: { action: "resume", sessionId: params.sessionId },
          };
        }
        case "load": {
          if (!params.sessionId) {
            throw new Error("sessionId is required for action 'load'.");
          }
          await manager.loadSession(ctx, params.sessionId);
          return {
            content: [{ type: "text", text: `Loaded Antigravity ACP session: ${params.sessionId}` }],
            details: { action: "load", sessionId: params.sessionId },
          };
        }
        case "fork": {
          const forkedId = await manager.forkSession(ctx);
          return {
            content: [{ type: "text", text: `Forked Antigravity ACP session -> ${forkedId}` }],
            details: { action: "fork", sessionId: forkedId },
          };
        }
        case "set_mode": {
          if (!params.mode) {
            throw new Error("mode is required for action 'set_mode'.");
          }
          await manager.setMode(ctx, params.mode);
          return {
            content: [{ type: "text", text: `Antigravity mode set to: ${params.mode}` }],
            details: { action: "set_mode", mode: params.mode },
          };
        }
        case "set_config": {
          if (!params.configId || !params.configValue) {
            throw new Error("configId and configValue are required for action 'set_config'.");
          }
          await manager.setConfigOption(ctx, params.configId, params.configValue);
          return {
            content: [
              {
                type: "text",
                text: `Antigravity config '${params.configId}' set to '${params.configValue}'.`,
              },
            ],
            details: {
              action: "set_config",
              configId: params.configId,
              configValue: params.configValue,
            },
          };
        }
        case "cancel": {
          await manager.cancel(ctx);
          return {
            content: [{ type: "text", text: "Sent cancellation request to Antigravity ACP." }],
            details: { action: "cancel" },
          };
        }
        case "close": {
          await manager.closeSession(ctx);
          return {
            content: [{ type: "text", text: "Closed active Antigravity ACP session." }],
            details: { action: "close" },
          };
        }
        case "reset": {
          await manager.reset(ctx);
          return {
            content: [{ type: "text", text: "Reset Antigravity ACP bridge and stopped server process." }],
            details: { action: "reset" },
          };
        }
        default: {
          throw new Error(`Unknown antigravity_session action: ${String(params.action)}`);
        }
      }
    },
  });
}
