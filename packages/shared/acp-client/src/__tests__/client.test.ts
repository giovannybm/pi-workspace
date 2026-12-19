import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent } from "@agentclientprotocol/sdk";
import {
  AntigravityAcpClient,
  buildAgyAcpArgs,
  isQuotaNotice,
  parseSafeBoolean,
  redactText,
  resolvePermissionByPolicy,
} from "../index.js";

function createMockAntigravityAgent() {
  const cancelledSessions: string[] = [];
  let loadCalls = 0;
  let lastMcpServers: unknown[] = [];
  let currentMode = "default";
  const sessions = new Map<string, { cwd: string }>();

  const mockAgent = agent({ name: "mock-antigravity" })
    .onRequest(AGENT_METHODS.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "Mock Antigravity ACP", version: "0.0.1-test" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: [],
    }))
    .onRequest(AGENT_METHODS.session_new, ({ params }) => {
      const sessionId = `sess-${sessions.size + 1}`;
      lastMcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      sessions.set(sessionId, { cwd: params.cwd });
      return {
        sessionId,
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: "default", name: "Default", description: "Ask before edits" },
            { id: "auto_edit", name: "Auto Edit", description: "Auto-approve edits" },
            { id: "yolo", name: "YOLO", description: "Auto-approve all tools" },
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
          },
        ],
      };
    })
    .onRequest(AGENT_METHODS.session_load, async ({ params, client }) => {
      loadCalls += 1;
      // Replay old history before resolving (must be suppressed by client).
      await client.notify(CLIENT_METHODS.session_update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "REPLAYED OLD HISTORY" },
        },
      });
      return {};
    })
    .onRequest(AGENT_METHODS.session_list, () => ({
      sessions: Array.from(sessions.entries()).map(([sessionId, info]) => ({
        sessionId,
        cwd: info.cwd,
        title: `Session ${sessionId}`,
      })),
    }))
    .onRequest(AGENT_METHODS.session_set_mode, async ({ params, client }) => {
      currentMode = params.modeId;
      await client.notify(CLIENT_METHODS.session_update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: currentMode,
        },
      });
      return {};
    })
    .onRequest(AGENT_METHODS.session_close, ({ params }) => {
      sessions.delete(params.sessionId);
      return {};
    })
    .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
      cancelledSessions.push(params.sessionId);
    })
    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
      const firstBlock = params.prompt[0];
      const promptText = firstBlock && firstBlock.type === "text" ? firstBlock.text : "";

      await client.notify(CLIENT_METHODS.session_update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Analyzing request..." },
        },
      });

      if (promptText.includes("ask-user-form")) {
        const answer = await client.request(CLIENT_METHODS.elicitation_create, {
          sessionId: params.sessionId,
          mode: "form",
          message: "Choose deployment target",
          requestedSchema: {
            type: "object",
            properties: {
              env: {
                type: "string",
                title: "Environment",
                enum: ["staging", "production"],
              },
              confirm: {
                type: "boolean",
                title: "Run migrations?",
                default: true,
              },
            },
            required: ["env"],
          },
        });
        const content =
          answer.action === "accept" && "content" in answer && answer.content
            ? (answer.content as Record<string, unknown>)
            : undefined;
        const reply = content
          ? `Accepted: env=${String(content.env)} confirm=${String(content.confirm)}`
          : `Action: ${answer.action}`;
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (promptText.includes("swarm-demo")) {
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "swarm", description: "Run a multi-agent swarm" },
              { name: "plan", description: "Plan before coding" },
            ],
          },
        });
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker-1",
            title: "frontend-worker",
            description: "Updates UI components",
          },
        });
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: "worker-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "wtc-1",
            title: "Edit button.tsx",
            kind: "edit",
            status: "in_progress",
          },
        });
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: "Split task across workers", priority: "high", status: "completed" },
              { content: "Verify build", priority: "medium", status: "in_progress" },
            ],
          },
        });
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Swarm completed." },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (promptText.includes("quota-after-thought")) {
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Third-party quota reached",
            description: "Quota exhausted for this account",
          },
        });
        return { stopReason: "end_turn" };
      }

      if (promptText.includes("needs-permission")) {
        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Write hello.txt",
            kind: "edit",
            status: "pending",
            content: [
              {
                type: "diff",
                path: "hello.txt",
                oldText: "old",
                newText: "new",
              },
            ],
          },
        });

        const decision = await client.request(CLIENT_METHODS.session_request_permission, {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc-1",
            title: "Write hello.txt",
            kind: "edit",
            status: "pending",
          },
          options: [
            { optionId: "opt-allow", name: "Allow once", kind: "allow_once" },
            { optionId: "opt-always", name: "Allow always", kind: "allow_always" },
            { optionId: "opt-deny", name: "Deny", kind: "reject_once" },
          ],
        });

        const approved =
          decision.outcome.outcome === "selected" && decision.outcome.optionId !== "opt-deny";

        // Emit legacy approved-echo frame that must be ignored.
        if (approved) {
          await client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-echo",
              status: "failed",
              rawOutput: "Tool call was approved but never executed",
            },
          });
        }

        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: approved ? "completed" : "failed",
          },
        });

        await client.notify(CLIENT_METHODS.session_update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: approved ? "Permission granted and file written." : "Permission denied.",
            },
          },
        });

        return {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
        };
      }

      await client.notify(CLIENT_METHODS.session_update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Echo: ${promptText}` },
        },
      });

      return { stopReason: "end_turn" };
    });

  return {
    mockAgent,
    getCancelledSessions: () => cancelledSessions,
    getLoadCalls: () => loadCalls,
    getLastMcpServers: () => lastMcpServers,
  };
}

describe("@pi-workspace/acp-client", () => {
  it("builds expected agy acp CLI arguments", () => {
    const args = buildAgyAcpArgs({
      sandbox: true,
      dangerouslySkipPermissions: true,
      addDirs: ["/tmp/extra"],
      agent: "custom",
      extraArgs: ["--foo"],
    });
    assert.deepEqual(args, [
      "acp",
      "--stdio",
      "--disable-telemetry",
      "--sandbox",
      "--dangerously-skip-permissions",
      "--agent",
      "custom",
      "--add-dir",
      "/tmp/extra",
      "--foo",
    ]);
  });

  it("redacts secrets, parses safe booleans, and detects quota notices", () => {
    assert.equal(
      redactText("Authorization: Bearer ya29.secret_token_value_1234567890"),
      "Authorization: Bearer [REDACTED]",
    );
    assert.equal(
      redactText("key=AIzaSyA1234567890abcdefghijklmno"),
      "key=[REDACTED_GOOGLE_API_KEY]",
    );
    assert.equal(parseSafeBoolean("off", true), false);
    assert.equal(parseSafeBoolean("false", true), false);
    assert.equal(parseSafeBoolean("0", true), false);
    assert.equal(parseSafeBoolean("on", false), true);
    assert.equal(parseSafeBoolean("invalid", false), false);
    assert.equal(isQuotaNotice("Third-party quota reached"), true);
    assert.equal(isQuotaNotice("RESOURCE_EXHAUSTED 429"), true);
    assert.equal(isQuotaNotice("All checks passed"), false);
  });

  it("resolves static permission policies accurately", () => {
    const options = [
      { optionId: "a1", name: "Allow once", kind: "allow_once" as const },
      { optionId: "a2", name: "Allow always", kind: "allow_always" as const },
      { optionId: "r1", name: "Reject once", kind: "reject_once" as const },
    ];
    assert.deepEqual(resolvePermissionByPolicy(options, "allow-once"), {
      outcome: { outcome: "selected", optionId: "a1" },
    });
    assert.deepEqual(resolvePermissionByPolicy(options, "allow-always"), {
      outcome: { outcome: "selected", optionId: "a2" },
    });
    assert.deepEqual(resolvePermissionByPolicy(options, "deny"), {
      outcome: { outcome: "selected", optionId: "r1" },
    });
  });

  it("handles full ACP lifecycle, diffs, permission memory, held sessions, and quota notices", async () => {
    const { mockAgent, getLoadCalls, getLastMcpServers } = createMockAntigravityAgent();
    const permissionPrompts: string[] = [];
    const seenUpdates: string[] = [];

    const client = new AntigravityAcpClient({
      cwd: "/tmp/pi-workspace-test",
      transport: mockAgent,
      permissionPolicy: "ask",
      mcpServers: [
        {
          name: "stitch",
          type: "http",
          url: "https://stitch.googleapis.com/mcp",
          headers: [{ name: "X-Goog-Api-Key", value: "test-key" }],
        },
      ],
      onElicitationRequest: async () => ({
        action: "accept",
        content: { env: "staging", confirm: true },
      }),
      onSessionUpdate: (_sid, update) => seenUpdates.push(update.sessionUpdate),
      onPermissionRequest: async (req) => {
        permissionPrompts.push(req.toolCall.title ?? req.toolCall.toolCallId);
        // Choose allow_always so a second identical request reuses memory without prompting.
        return { outcome: { outcome: "selected", optionId: "opt-always" } };
      },
    });

    const init = await client.connect();
    assert.equal(init.agentInfo?.name, "Mock Antigravity ACP");

    const session = await client.newSession();
    assert.equal(session.sessionId, "sess-1");
    assert.equal(getLastMcpServers().length, 1);
    assert.deepEqual(client.getStatus().mcpServerNames, ["stitch"]);

    // Calling loadSession on an already-held session must NOT re-trigger session/load (issue #21).
    await client.loadSession("sess-1");
    assert.equal(getLoadCalls(), 0);

    // Loading a non-held session suppresses history replay notifications.
    await client.loadSession("sess-external");
    assert.equal(getLoadCalls(), 1);
    assert.equal(seenUpdates.includes("agent_message_chunk"), false);

    // Switch back to held session without reloading.
    assert.equal(client.reuseHeldSession("sess-1"), true);

    const result = await client.prompt("hello needs-permission");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.thoughts, "Analyzing request...");
    assert.equal(result.text, "Permission granted and file written.");
    assert.equal(result.toolCalls.length, 1); // approved-echo frame dropped
    assert.equal(result.toolCalls[0]?.status, "completed");
    assert.equal(result.diffs.length, 1);
    assert.equal(result.diffs[0]?.path, "hello.txt");
    assert.equal(result.usage?.totalTokens, 155);
    assert.deepEqual(permissionPrompts, ["Write hello.txt"]);

    // Second identical permission request reuses allow_always memory without prompting again.
    await client.prompt("second needs-permission");
    assert.deepEqual(permissionPrompts, ["Write hello.txt"]);

    // Quota notice emitted after thinking is detected (issues #39 & #43).
    const quotaTurn = await client.prompt("quota-after-thought");
    assert.ok(quotaTurn.quotaNotice?.includes("Third-party quota reached"));

    // Orchestration / swarm updates: availableCommands, subagents, child tool calls, and plans.
    const seenTypes: string[] = [];
    const swarmTurn = await client.prompt("swarm-demo", {
      onProgress: (ev) => seenTypes.push(ev.type),
    });
    assert.equal(swarmTurn.text, "Swarm completed.");
    assert.equal(swarmTurn.subagents.length, 1);
    assert.equal(swarmTurn.subagents[0]?.title, "frontend-worker");
    assert.equal(swarmTurn.subagents[0]?.lastActivity, "tool: Edit button.tsx");
    assert.equal(swarmTurn.plan.length, 2);
    assert.equal(client.getAvailableCommands().length, 2);
    assert.ok(seenTypes.includes("subagent"));
    assert.ok(seenTypes.includes("subagent_message"));
    assert.ok(seenTypes.includes("plan"));

    // Elicitation form question handling.
    const formTurn = await client.prompt("ask-user-form");
    assert.equal(formTurn.text, "Accepted: env=staging confirm=true");

    await client.setMode("auto_edit");
    assert.equal(client.getStatus().currentModeId, "auto_edit");

    const listed = await client.listSessions();
    assert.equal(listed.sessions.length, 1);

    await client.dispose();
    assert.equal(client.isConnected, false);
  });

  it("completes a live initialize handshake with local agy acp when installed", async (t) => {
    const check = spawnSync("agy", ["--help"], { encoding: "utf8" });
    if (check.error) {
      t.skip("agy CLI not available on PATH");
      return;
    }

    const client = new AntigravityAcpClient({
      cwd: process.cwd(),
      disableTelemetry: true,
    });

    try {
      const init = await client.connect();
      assert.equal(init.protocolVersion, PROTOCOL_VERSION);
      assert.ok(init.agentInfo?.name.toLowerCase().includes("antigravity"));
    } finally {
      await client.dispose();
    }
  });
});
