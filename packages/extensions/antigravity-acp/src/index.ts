import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AntigravityBridgeManager } from "./bridge-manager.js";
import { registerBridgeCommands, runInteractiveAgyPrompt } from "./commands.js";
import {
  isAntigravityModelActive,
  matchAntigravityOrchestrationInput,
  registerAntigravityOrchestration,
  runOrchestrationCommand,
  syncAntigravityOnlyTools,
} from "./orchestration.js";
import { registerAntigravityProvider } from "./provider.js";
import { registerBridgeTools } from "./tools.js";

/**
 * Pi extension bridging Pi (`pi.dev`) and Google Antigravity (`agy acp`)
 * over Gemini's Agent Client Protocol (ACP).
 *
 * Provides:
 * 1. Native Pi model provider (`antigravity/*`) visible in `pi --list-models` and `/model`.
 * 2. Delegation tools (`antigravity_prompt`, `antigravity_session`).
 * 3. Antigravity-only orchestration (`/swarm`, `/teamwork`, `/boost`, `/plan`, `/goal`,
 *    `/grill-me`, `/browser`, `/run-workflow`, `/agy-orch`, `/agy-agent`, and dynamic
 *    `antigravity_orchestrate` tool active only when an `antigravity/*` model is selected).
 * 4. Interactive commands (`/agy`, `/agy-attach`, `/agy-status`, `/agy-mode`, `/agy-model`, etc.).
 * 5. Global persistent configuration (`~/.pi/agent/antigravity-acp.json`) defaulting to
 *    non-nagging `allow-always` + `auto` mode.
 */
export default async function antigravityAcpExtension(pi: ExtensionAPI): Promise<void> {
  pi.registerFlag("agy-bin", {
    description: "Override the path to the Antigravity CLI binary (default: agy)",
    type: "string",
  });

  pi.registerFlag("agy-permissions", {
    description:
      "Permission policy for ACP tool requests: ask | allow-once | allow-always | deny",
    type: "string",
  });

  pi.registerFlag("agy-sandbox", {
    description: "Launch `agy acp` with `--sandbox` enabled",
    type: "boolean",
  });

  const manager = new AntigravityBridgeManager(pi);

  await registerAntigravityProvider(pi, manager);
  registerBridgeTools(pi, manager);
  registerBridgeCommands(pi, manager);
  registerAntigravityOrchestration(pi, manager);

  pi.on("session_start", async (_event, ctx) => {
    manager.restoreFromSession(ctx);
    syncAntigravityOnlyTools(pi, ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    syncAntigravityOnlyTools(pi, ctx);
  });

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") {
      return { action: "continue" };
    }

    // Intercept Antigravity orchestration commands (/swarm, /teamwork, /boost, /plan, ...)
    // ONLY while an `antigravity/*` model is selected in Pi.
    if (isAntigravityModelActive(ctx)) {
      const orch = matchAntigravityOrchestrationInput(event.text, manager);
      if (orch) {
        await runOrchestrationCommand(pi, manager, ctx, orch.command, orch.args);
        return { action: "handled" };
      }
    }

    if (!manager.isAttached) {
      return { action: "continue" };
    }
    // Let slash commands pass through to Pi / extension handlers.
    if (event.text.trimStart().startsWith("/")) {
      return { action: "continue" };
    }

    await runInteractiveAgyPrompt(pi, manager, ctx, event.text);
    return { action: "handled" };
  });

  pi.on("session_shutdown", async () => {
    await manager.dispose();
  });
}
