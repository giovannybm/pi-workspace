import os from "node:os";
import {
  VERSION,
  copyToClipboard,
  getMarkdownTheme,
  highlightCode,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI, TerminalColorMode } from "@earendil-works/pi-tui";
import { registerCompactToolRenderer } from "./compact-tools.ts";
import { installGioCopyButtons, type CopyButtonController } from "./copy-buttons.ts";
import { GioRoundedEditor } from "./editor.ts";
import { applyGioFooter } from "./footer.ts";
import { readDetailedGitStatus, type DetailedGitStatus } from "./git-status.ts";
import { boxAssistantMarkdown, splitMarkdownSegments } from "./output-box.ts";
import { renderGioDevHeader } from "./pixel-art.ts";
import { TurnTelemetryTracker, formatTurnTelemetry } from "./telemetry.ts";
import { ThinkingPeekController, type ThinkingPeekMode } from "./thinking-peek.ts";

function shortenHomePath(cwd: string): string {
  const home = os.homedir();
  if (home && cwd.startsWith(home)) {
    return `~${cwd.slice(home.length) || ""}`;
  }
  return cwd;
}

function getThemeColorMode(theme: Theme): TerminalColorMode {
  const candidate = (theme as unknown as { getColorMode?: () => TerminalColorMode })
    .getColorMode?.();
  return candidate ?? "truecolor";
}

function extractLastAssistantText(ctx: ExtensionContext): string | null {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type === "message" && entry.message.role === "assistant") {
      const parts = entry.message.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text);
      const joined = parts.join("\n").trim();
      if (joined) return joined;
    }
  }
  return null;
}

/**
 * Pi extension bundled with `@pi-workspace/pi-theme-gio-dev`.
 *
 * Features:
 * 1. Startup pixel-art header: `gio.dev    (pi info)       (pi logo)`
 * 2. Borderless `#9c7ca5` output background cards with separated language bar + top-right `[Copy]`
 * 3. Rounded prompt editor with breathing outer margin
 * 4. Colorful responsive status bar footer with live detailed Git counters (`+2 !3 ?1 ↑1`)
 * 5. Live 1–2 line Thinking Peek when thinking is hidden
 * 6. End-of-turn telemetry (`tok/s`, TTFT, duration, tokens)
 * 7. Compact 1-line tool view expandable on click or `Ctrl+O`
 */
export default function gioDevThemeExtension(pi: ExtensionAPI): void {
  let headerEnabled = true;
  let outputCardsEnabled = true;
  let editorEnabled = true;
  let footerEnabled = true;
  let telemetryEnabled = true;
  let compactToolsEnabled = true;

  let currentColorMode: TerminalColorMode = "truecolor";
  let activeTui: TUI | undefined;
  let footerTui: { requestRender: () => void } | undefined;
  let copyButtons: CopyButtonController | undefined;

  let latestGitStatus: DetailedGitStatus | null = null;
  let gitRefreshTimer: NodeJS.Timeout | undefined;
  let gitCwd = process.cwd();

  const thinkingPeek = new ThinkingPeekController();
  const telemetry = new TurnTelemetryTracker();

  const refreshGitNow = () => {
    const targetCwd = gitCwd;
    void readDetailedGitStatus(targetCwd).then((status) => {
      if (targetCwd !== gitCwd) return;
      latestGitStatus = status;
      footerTui?.requestRender();
    });
  };

  const scheduleGitRefresh = (delayMs: number = 250) => {
    if (gitRefreshTimer) clearTimeout(gitRefreshTimer);
    gitRefreshTimer = setTimeout(() => {
      gitRefreshTimer = undefined;
      refreshGitNow();
    }, delayMs);
    gitRefreshTimer.unref();
  };

  const ensureCopyButtons = () => {
    if (!copyButtons) {
      copyButtons = installGioCopyButtons({
        getTui: () => activeTui,
        isEnabled: () => outputCardsEnabled,
      });
    }
    return copyButtons;
  };

  const syncThemeMode = (ctx: ExtensionContext) => {
    if (ctx.hasUI) {
      currentColorMode = getThemeColorMode(ctx.ui.theme);
    }
  };

  const applyHeader = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setHeader((tui, theme) => {
      activeTui = tui;
      return {
        render(width: number): string[] {
          const modelLabel = ctx.model
            ? `${ctx.model.provider}/${ctx.model.id}`
            : undefined;
          return renderGioDevHeader(width, {
            version: VERSION,
            modelLabel,
            cwdLabel: shortenHomePath(ctx.cwd),
            hintsLine: "esc interrupt · ctrl+c clear · /model · /copy-code",
            colorMode: getThemeColorMode(theme),
            styleAccent: (t) => theme.fg("accent", t),
            styleMuted: (t) => theme.fg("muted", t),
            styleDim: (t) => theme.fg("dim", t),
          });
        },
        invalidate() {},
      };
    });
  };

  const applyEditor = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
      activeTui = tui;
      return new GioRoundedEditor(tui, editorTheme, keybindings, ctx.ui.theme);
    });
  };

  const applyFooter = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    applyGioFooter(ctx, {
      getThinkingLevel: () => pi.getThinkingLevel(),
      getGitStatus: () => latestGitStatus,
      onRefreshGit: () => scheduleGitRefresh(50),
      onTuiReady: (tui) => {
        footerTui = tui;
      },
    });
  };

  // Compact 1-line tool rendering (expandable on click or Ctrl+O)
  registerCompactToolRenderer(pi, () => compactToolsEnabled);

  // Borderless #9c7ca5 background cards + separated code language bar + clickable [Copy]
  pi.registerMarkdownTransformer(
    (markdown, { messageType, availableWidth, isStreaming }) => {
      if (!outputCardsEnabled || messageType !== "assistant") {
        return markdown;
      }
      const controller = ensureCopyButtons();
      return boxAssistantMarkdown(markdown, availableWidth, {
        colorMode: currentColorMode,
        markdownTheme: getMarkdownTheme(),
        highlightCode: (code, lang) => highlightCode(code, lang),
        isStreaming,
        createCopyMarker: controller.isActive()
          ? (text) => controller.createMarker(text)
          : undefined,
      });
    },
    { messageTypes: ["assistant"] },
  );

  // Lifecycle wiring
  pi.on("session_start", async (_event, ctx) => {
    gitCwd = ctx.cwd;
    syncThemeMode(ctx);
    ensureCopyButtons();
    refreshGitNow();
    if (headerEnabled) applyHeader(ctx);
    if (editorEnabled) applyEditor(ctx);
    if (footerEnabled) applyFooter(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    syncThemeMode(ctx);
    if (headerEnabled) applyHeader(ctx);
    if (footerEnabled) applyFooter(ctx);
  });

  pi.on("agent_start", async () => {
    telemetry.onAgentStart();
  });

  pi.on("turn_start", async () => {
    telemetry.onTurnStart();
  });

  pi.on("message_start", async (event) => {
    if (event.message.role === "assistant") {
      thinkingPeek.onMessageStart();
    }
  });

  pi.on("message_update", async (event, ctx) => {
    const streamEvent = event.assistantMessageEvent;
    if (!streamEvent) return;
    thinkingPeek.onAssistantEvent(streamEvent, ctx);
    telemetry.onAssistantEvent(streamEvent);
  });

  pi.on("message_end", async (event) => {
    if (event.message.role === "assistant") {
      telemetry.onAssistantMessageEnd(event.message);
    }
  });

  pi.on("tool_execution_end", async () => {
    scheduleGitRefresh(250);
  });

  pi.on("agent_settled", async (event, ctx) => {
    thinkingPeek.onSettled(ctx);
    scheduleGitRefresh(50);

    const summary = telemetry.finalize();
    if (telemetryEnabled && !event.aborted && summary && ctx.hasUI) {
      ctx.ui.notify(formatTurnTelemetry(summary), "info");
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (gitRefreshTimer) {
      clearTimeout(gitRefreshTimer);
      gitRefreshTimer = undefined;
    }
    thinkingPeek.reset(ctx);
    telemetry.reset();
    copyButtons?.cleanup();
    copyButtons = undefined;
    activeTui = undefined;
    footerTui = undefined;
  });

  // Toggle & utility commands
  pi.registerCommand("gio-header", {
    description: "Toggle the gio.dev pixel-art startup header (on | off)",
    handler: async (args, ctx) => {
      syncThemeMode(ctx);
      const mode = args.trim().toLowerCase();
      headerEnabled = mode === "on" ? true : mode === "off" ? false : !headerEnabled;
      if (headerEnabled) {
        applyHeader(ctx);
        ctx.ui.notify("gio.dev pixel-art header enabled.", "info");
      } else {
        ctx.ui.setHeader(undefined);
        ctx.ui.notify("Built-in Pi header restored.", "info");
      }
    },
  });

  pi.registerCommand("gio-box", {
    description: "Toggle #9c7ca5 background cards around assistant text & code (on | off)",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      outputCardsEnabled =
        mode === "on" ? true : mode === "off" ? false : !outputCardsEnabled;
      ctx.ui.notify(
        outputCardsEnabled
          ? "Output background cards (#9c7ca5) enabled."
          : "Output background cards disabled.",
        "info",
      );
    },
  });

  pi.registerCommand("gio-editor", {
    description: "Toggle the rounded prompt editor with outer margin (on | off)",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      editorEnabled = mode === "on" ? true : mode === "off" ? false : !editorEnabled;
      if (editorEnabled) {
        applyEditor(ctx);
        ctx.ui.notify("Rounded prompt editor enabled.", "info");
      } else {
        ctx.ui.setEditorComponent(undefined);
        ctx.ui.notify("Built-in Pi editor restored.", "info");
      }
    },
  });

  pi.registerCommand("gio-footer", {
    description: "Toggle the colorful gio-dev status bar footer with Git status (on | off)",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      footerEnabled = mode === "on" ? true : mode === "off" ? false : !footerEnabled;
      if (footerEnabled) {
        applyFooter(ctx);
        refreshGitNow();
        ctx.ui.notify("Colorful gio-dev footer enabled.", "info");
      } else {
        ctx.ui.setFooter(undefined);
        ctx.ui.notify("Built-in Pi footer restored.", "info");
      }
    },
  });

  pi.registerCommand("gio-peek", {
    description: "Configure live hidden-thinking peek lines (off | 1 | 2)",
    handler: async (args, ctx) => {
      const raw = args.trim().toLowerCase();
      let next: ThinkingPeekMode;
      if (raw === "off" || raw === "0") next = "off";
      else if (raw === "1") next = 1;
      else if (raw === "2") next = 2;
      else {
        const cur = thinkingPeek.getMode();
        next = cur === 2 ? 1 : cur === 1 ? "off" : 2;
      }
      thinkingPeek.setMode(next, ctx);
      ctx.ui.notify(
        next === "off"
          ? "Thinking peek disabled."
          : `Thinking peek set to ${next} ${next === 1 ? "line" : "lines"}.`,
        "info",
      );
    },
  });

  pi.registerCommand("gio-telemetry", {
    description: "Toggle end-of-turn telemetry summary (on | off)",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      telemetryEnabled =
        mode === "on" ? true : mode === "off" ? false : !telemetryEnabled;
      ctx.ui.notify(
        telemetryEnabled ? "Turn telemetry enabled." : "Turn telemetry disabled.",
        "info",
      );
    },
  });

  pi.registerCommand("gio-tools", {
    description: "Switch tool view between compact 1-line rows and native cards (compact | native)",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();
      if (mode === "compact") compactToolsEnabled = true;
      else if (mode === "native") compactToolsEnabled = false;
      else compactToolsEnabled = !compactToolsEnabled;
      ctx.ui.notify(
        compactToolsEnabled
          ? "Compact tool view enabled (click or Ctrl+O to expand)."
          : "Native Pi tool view restored.",
        "info",
      );
    },
  });

  pi.registerCommand("copy-code", {
    description: "Copy a code block from the last assistant message (clean, no wraps)",
    handler: async (_args, ctx) => {
      const lastText = extractLastAssistantText(ctx);
      if (!lastText) {
        ctx.ui.notify("No assistant message found to copy.", "warning");
        return;
      }
      const codeBlocks = splitMarkdownSegments(lastText).filter(
        (s) => s.kind === "code",
      );
      if (codeBlocks.length === 0) {
        await copyToClipboard(lastText);
        ctx.ui.notify("Copied last assistant message.", "info");
        return;
      }

      let chosen = codeBlocks[codeBlocks.length - 1]!;
      if (codeBlocks.length > 1 && ctx.hasUI) {
        const labels = codeBlocks.map((b, idx) => {
          const firstLine = (b.content.split("\n")[0] ?? "").trim().slice(0, 48);
          return `#${idx + 1} [${b.lang || "code"}] ${firstLine}`;
        });
        const picked = await ctx.ui.select("Select code block to copy:", labels);
        if (!picked) return;
        const idx = labels.indexOf(picked);
        if (idx >= 0 && codeBlocks[idx]) {
          chosen = codeBlocks[idx]!;
        }
      }

      await copyToClipboard(chosen.content);
      ctx.ui.notify(`Copied ${chosen.lang || "code"} block to clipboard!`, "info");
    },
  });
}
