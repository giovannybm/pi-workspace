import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  discoverAgyAgents,
  type PlanEntry,
  type TrackedSubagent,
} from "@pi-workspace/acp-client";
import { Type } from "typebox";
import {
  BRIDGE_WIDGET_KEY,
  type AntigravityBridgeManager,
} from "./bridge-manager.js";
import { formatTurnResult } from "./formatters.js";
import { ANTIGRAVITY_PROVIDER_ID } from "./provider.js";

export const ORCHESTRATION_TOOL_NAME = "antigravity_orchestrate";

export const BUILTIN_AGY_ORCHESTRATION_COMMANDS = [
  {
    name: "swarm",
    description: "Run parallel collaborating agents on a shared board (quota heavy)",
  },
  {
    name: "teamwork",
    description: "Invoke a team of agents for a large project",
  },
  {
    name: "boost",
    description: "Invoke the Boost multi-agent orchestrator for complex tasks",
  },
  {
    name: "plan",
    description: "Plan carefully before executing a task",
  },
  {
    name: "goal",
    description: "Run autonomously until the specified goal is finished",
  },
  {
    name: "grill-me",
    description: "Interactive interview to align on design & plan",
  },
  {
    name: "browser",
    description: "Invoke the Antigravity browser agent for web tasks",
  },
  {
    name: "run-workflow",
    description: "Run a Python multi-agent workflow (parallel/pipeline/phase)",
  },
  {
    name: "schedule",
    description: "Schedule a one-shot timer or recurring cron instruction",
  },
  {
    name: "learn",
    description: "Capture reusable skills or rules from recent work",
  },
] as const;

const BUILTIN_ORCH_SET = new Set<string>(
  BUILTIN_AGY_ORCHESTRATION_COMMANDS.map((c) => c.name),
);

export function isAntigravityModelActive(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID;
}

/**
 * Checks whether a raw slash command (e.g. `/swarm refactor tests`) matches an Antigravity
 * orchestration command (either built-in or advertised dynamically via `available_commands_update`).
 */
export function matchAntigravityOrchestrationInput(
  rawText: string,
  manager: AntigravityBridgeManager,
): { command: string; args: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) return null;

  const match = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;

  const cmd = match[1]!.toLowerCase();
  const args = (match[2] ?? "").trim();

  // Never hijack Pi built-ins like /compact or /model.
  if (cmd === "compact") return null;

  const dynamicNames = new Set(
    manager.getAvailableCommands().map((c) => c.name.toLowerCase()),
  );
  if (BUILTIN_ORCH_SET.has(cmd) || dynamicNames.has(cmd)) {
    return { command: cmd, args };
  }
  return null;
}

/**
 * Dynamically activates `antigravity_orchestrate` ONLY while an `antigravity/*` model
 * is selected in Pi, and deactivates it whenever switching to any other provider.
 */
export function syncAntigravityOnlyTools(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): void {
  const active = pi.getActiveTools();
  const hasTool = active.includes(ORCHESTRATION_TOOL_NAME);
  const shouldHaveTool = isAntigravityModelActive(ctx);

  if (shouldHaveTool && !hasTool) {
    pi.setActiveTools([...active, ORCHESTRATION_TOOL_NAME]);
  } else if (!shouldHaveTool && hasTool) {
    pi.setActiveTools(active.filter((name) => name !== ORCHESTRATION_TOOL_NAME));
  }
}

function buildOrchestrationWidgetLines(
  command: string,
  statusLine: string,
  subagents: Map<string, TrackedSubagent>,
  plan: PlanEntry[],
  streamedText: string,
): string[] {
  const lines: string[] = [`Antigravity /${command} — ${statusLine}`];

  if (subagents.size > 0) {
    lines.push("Workers:");
    for (const worker of Array.from(subagents.values()).slice(-6)) {
      const name = worker.title || worker.sessionId.slice(0, 8);
      const state = worker.state ? ` [${worker.state}]` : "";
      const activity = worker.lastActivity ? ` — ${worker.lastActivity}` : "";
      lines.push(`  ↳ ${name}${state}${activity}`);
    }
  }

  if (plan.length > 0) {
    lines.push("Plan:");
    for (const entry of plan.slice(0, 5)) {
      const icon =
        entry.status === "completed"
          ? "✓"
          : entry.status === "in_progress"
            ? "▶"
            : "○";
      lines.push(`  ${icon} ${entry.content}`);
    }
  }

  if (streamedText.trim()) {
    const tail = streamedText.trim().split("\n").slice(-4);
    lines.push(...tail);
  }

  return lines;
}

/**
 * Executes an Antigravity orchestration slash command (such as `/swarm`, `/teamwork`,
 * `/boost`, `/plan`, `/goal`) over `agy acp`, rendering a live TUI progress widget for
 * workers/subagents, plan updates, and streaming text.
 */
export async function runOrchestrationCommand(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
  ctx: ExtensionContext,
  command: string,
  args: string,
): Promise<void> {
  if (!isAntigravityModelActive(ctx)) {
    ctx.ui.notify(
      `/${command} is only available when an antigravity/* model is selected (use /model to switch).`,
      "warning",
    );
    return;
  }

  const promptText = args ? `/${command} ${args}` : `/${command}`;
  let streamedText = "";
  let statusLine = "Starting orchestration…";
  const subagents = new Map<string, TrackedSubagent>();
  let plan: PlanEntry[] = [];

  const updateWidget = () => {
    if (!ctx.hasUI) return;
    ctx.ui.setWidget(
      BRIDGE_WIDGET_KEY,
      buildOrchestrationWidgetLines(command, statusLine, subagents, plan, streamedText),
    );
  };

  updateWidget();

  try {
    const result = await manager.runPrompt(ctx, {
      prompt: promptText,
      model: ctx.model?.id,
      onProgress: (event) => {
        if (event.type === "text" && event.delta) {
          streamedText += event.delta;
          statusLine = "Streaming…";
          updateWidget();
        } else if (event.type === "thought") {
          statusLine = "Thinking…";
          updateWidget();
        } else if (event.type === "tool_call" && event.toolCall) {
          statusLine = `Tool: ${event.toolCall.title}`;
          updateWidget();
        } else if (event.type === "subagent" && event.subagent) {
          subagents.set(event.subagent.sessionId, event.subagent);
          statusLine = `${subagents.size} active worker(s)`;
          updateWidget();
        } else if (event.type === "subagent_message" && event.subagent) {
          subagents.set(event.subagent.sessionId, event.subagent);
          statusLine = `${event.subagent.title || "worker"}: ${event.delta || "working"}`;
          updateWidget();
        } else if (event.type === "plan" && event.plan) {
          plan = event.plan;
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
        customType: "antigravity-acp-orchestration",
        content: formatted,
        display: true,
        details: {
          command,
          sessionId: result.sessionId,
          stopReason: result.stopReason,
          subagentCount: result.subagents.length,
          toolCount: result.toolCalls.length,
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
    ctx.ui.notify(
      `Antigravity /${command} error: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

const orchestrateToolSchema = Type.Object({
  command: StringEnum([
    "swarm",
    "teamwork",
    "boost",
    "plan",
    "goal",
    "grill-me",
    "browser",
    "run-workflow",
  ] as const),
  task: Type.String({
    description: "Clear task instructions passed to the Antigravity orchestration command.",
  }),
});

export function registerAntigravityOrchestration(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
): void {
  // Tool registered inactive by default; activated ONLY when ctx.model.provider === "antigravity".
  pi.registerTool({
    name: ORCHESTRATION_TOOL_NAME,
    label: "Antigravity Orchestrate",
    description:
      "Invoke native Antigravity multi-agent orchestration commands (/swarm, /teamwork, /boost, /plan, /goal, /browser, /run-workflow) over ACP. Active only for antigravity/* models.",
    promptSnippet:
      "Run Antigravity native orchestration (/swarm, /teamwork, /boost, /plan, /goal, /browser, /run-workflow).",
    promptGuidelines: [
      "Use antigravity_orchestrate only when the user explicitly requests multi-agent orchestration such as /swarm, /teamwork, /boost, /goal, or /browser.",
    ],
    defaultActive: false,
    executionMode: "sequential",
    parameters: orchestrateToolSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!isAntigravityModelActive(ctx)) {
        throw new Error(
          "antigravity_orchestrate is restricted to antigravity/* models.",
        );
      }
      const command = String(params.command);
      const subagents = new Map<string, TrackedSubagent>();
      let streamed = "";

      const result = await manager.runPrompt(ctx, {
        prompt: `/${command} ${params.task}`,
        model: ctx.model?.id,
        signal,
        onProgress: (event) => {
          if (event.type === "text" && event.delta) {
            streamed += event.delta;
          } else if (
            (event.type === "subagent" || event.type === "subagent_message") &&
            event.subagent
          ) {
            subagents.set(event.subagent.sessionId, event.subagent);
          }
          onUpdate?.({
            content: [
              {
                type: "text",
                text:
                  streamed.slice(-1000) ||
                  `/${command} running (${subagents.size} worker(s))…`,
              },
            ],
            details: {
              command,
              workers: subagents.size,
            },
          });
        },
      });

      return {
        content: [{ type: "text", text: formatTurnResult(result, { includeDiffs: true }) }],
        details: {
          command,
          sessionId: result.sessionId,
          subagents: result.subagents.length,
          stopReason: result.stopReason,
        },
      };
    },
  });

  pi.registerCommand("agy-orch", {
    description:
      "Run an Antigravity orchestration command (/swarm, /teamwork, /boost, /plan, /goal...) — antigravity/* models only",
    getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
      const lower = prefix.trim().toLowerCase();
      const map = new Map<string, string>();
      for (const item of BUILTIN_AGY_ORCHESTRATION_COMMANDS) {
        map.set(item.name, item.description);
      }
      for (const dyn of manager.getAvailableCommands()) {
        if (dyn.name !== "compact" && !map.has(dyn.name)) {
          map.set(dyn.name, dyn.description);
        }
      }
      const items = Array.from(map.entries())
        .filter(([name]) => name.toLowerCase().startsWith(lower))
        .map(([name, desc]) => ({
          value: name,
          label: `${name} — ${desc.slice(0, 52)}`,
        }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (!isAntigravityModelActive(ctx)) {
        ctx.ui.notify(
          "/agy-orch requires an antigravity/* model. Pick one with /model first.",
          "warning",
        );
        return;
      }

      const trimmed = args.trim();
      if (!trimmed) {
        if (!ctx.hasUI) {
          ctx.ui.notify(
            `Usage: /agy-orch <${BUILTIN_AGY_ORCHESTRATION_COMMANDS.map((c) => c.name).join("|")}> <task>`,
            "info",
          );
          return;
        }
        const options = BUILTIN_AGY_ORCHESTRATION_COMMANDS.map(
          (c) => `/${c.name} — ${c.description}`,
        );
        const picked = await ctx.ui.select(
          "Select Antigravity orchestration command:",
          options,
        );
        if (!picked) return;
        const idx = options.indexOf(picked);
        const chosen = BUILTIN_AGY_ORCHESTRATION_COMMANDS[idx];
        if (!chosen) return;
        const task = await ctx.ui.input(
          `Task for /${chosen.name}:`,
          "Describe what the agents should do...",
        );
        if (!task?.trim()) return;
        await runOrchestrationCommand(pi, manager, ctx, chosen.name, task.trim());
        return;
      }

      const parts = trimmed.split(/\s+/);
      const command = parts[0]!.replace(/^\//, "").toLowerCase();
      const rest = trimmed.slice(parts[0]!.length).trim();
      await runOrchestrationCommand(pi, manager, ctx, command, rest);
    },
  });

  pi.registerCommand("agy-agent", {
    description:
      "List or select a custom Antigravity agent (`agy agents`) — antigravity/* models only",
    handler: async (args, ctx) => {
      if (!isAntigravityModelActive(ctx)) {
        ctx.ui.notify(
          "/agy-agent is only available when an antigravity/* model is selected.",
          "warning",
        );
        return;
      }

      const requested = args.trim();
      if (requested) {
        const nextAgent =
          requested.toLowerCase() === "default" || requested.toLowerCase() === "none"
            ? null
            : requested;
        await manager.setAgent(ctx, nextAgent);
        ctx.ui.notify(
          nextAgent
            ? `Antigravity custom agent set to '${nextAgent}' (applies on next turn).`
            : "Antigravity custom agent reset to default.",
          "info",
        );
        return;
      }

      const discovered = await discoverAgyAgents({ command: manager.getCommand() });
      if (!ctx.hasUI) {
        const list =
          discovered.length > 0
            ? discovered.map((a) => `- ${a.name}${a.description ? `: ${a.description}` : ""}`).join("\n")
            : "No custom Antigravity agents configured.";
        pi.sendMessage(
          {
            customType: "antigravity-acp-status",
            content: `Current agent: ${manager.configuredAgent ?? "(default)"}\n${list}`,
            display: true,
          },
          { triggerTurn: false },
        );
        return;
      }

      const choices = [
        `(default)${manager.configuredAgent === null ? " *" : ""}`,
        ...discovered.map(
          (a) =>
            `${a.name}${manager.configuredAgent === a.name ? " *" : ""}${a.description ? ` — ${a.description}` : ""}`,
        ),
      ];
      const picked = await ctx.ui.select("Select Antigravity agent:", choices);
      if (!picked) return;
      const idx = choices.indexOf(picked);
      const nextAgent = idx <= 0 ? null : (discovered[idx - 1]?.name ?? null);
      await manager.setAgent(ctx, nextAgent);
      ctx.ui.notify(
        nextAgent
          ? `Antigravity custom agent set to '${nextAgent}'.`
          : "Antigravity custom agent reset to default.",
        "info",
      );
    },
  });
}
