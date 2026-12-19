import os from "node:os";
import type {
  ExtensionContext,
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  foregroundAnsi,
  rgbColor,
  truncateToWidth,
  visibleWidth,
  type TerminalColorMode,
} from "@earendil-works/pi-tui";
import type { DetailedGitStatus } from "./git-status.ts";

const RESET = "\x1b[0m";
const LOGO_BLUE = rgbColor(79, 142, 179); // #4f8eb3
const LOGO_CORAL = rgbColor(228, 138, 122); // #e48a7a
const LOGO_YELLOW = rgbColor(234, 182, 93); // #eab65d
const OUTPUT_MAUVE = rgbColor(156, 124, 165); // #9c7ca5

export interface GioFooterSnapshot {
  cwd: string;
  gitBranch?: string | null;
  gitStatus?: DetailedGitStatus | null;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  contextPercent?: number;
  contextWindow?: number;
  inputTokens?: number;
  outputTokens?: number;
  extensionStatuses: Array<[string, string]>;
  colorMode?: TerminalColorMode;
}

function shortenCwd(cwd: string): string {
  const home = os.homedir();
  if (home && cwd.startsWith(home)) {
    return `~${cwd.slice(home.length) || ""}`;
  }
  return cwd;
}

function compactPath(displayPath: string, maxLen: number): string {
  if (displayPath.length <= maxLen) return displayPath;
  const parts = displayPath.split("/").filter(Boolean);
  if (parts.length <= 2) return truncateToWidth(displayPath, maxLen, "…");
  const prefix = displayPath.startsWith("~") ? "~/" : "/";
  const tail = parts.slice(-2).join("/");
  const candidate = `${prefix}…/${tail}`;
  return candidate.length <= maxLen ? candidate : truncateToWidth(tail, maxLen, "…");
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function stressThemeColor(percent: number): ThemeColor {
  if (percent >= 85) return "error";
  if (percent >= 60) return "warning";
  return "success";
}

function renderContextBar(
  percent: number,
  barWidth: number,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const color = stressThemeColor(clamped);
  return (
    themeFg("dim", "[") +
    themeFg(color, "█".repeat(filled)) +
    themeFg("dim", "░".repeat(empty)) +
    themeFg("dim", "]") +
    " " +
    themeFg(color, `${clamped.toFixed(0)}%`)
  );
}

function renderGitIndicators(
  git: DetailedGitStatus | null | undefined,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  if (!git) return "";
  const parts: string[] = [];
  if (git.conflicted > 0) parts.push(themeFg("error", `✕${git.conflicted}`));
  if (git.staged > 0) parts.push(themeFg("success", `+${git.staged}`));
  if (git.modified > 0) parts.push(themeFg("warning", `!${git.modified}`));
  if (git.untracked > 0) parts.push(themeFg("muted", `?${git.untracked}`));
  if (git.ahead > 0) parts.push(themeFg("success", `↑${git.ahead}`));
  if (git.behind > 0) parts.push(themeFg("warning", `↓${git.behind}`));
  if (parts.length === 0) return "";
  return `${themeFg("dim", "[")}${parts.join(" ")}${themeFg("dim", "]")}`;
}

function styleProviderModel(
  provider: string | undefined,
  modelId: string | undefined,
  mode: TerminalColorMode,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  if (!modelId) return "";
  const fg = (c: ReturnType<typeof rgbColor>, t: string) =>
    `${foregroundAnsi(c, mode)}${t}${RESET}`;

  const provLower = (provider ?? "").toLowerCase();
  const providerStyled = !provider
    ? ""
    : provLower.includes("antigravity")
      ? fg(OUTPUT_MAUVE, provider)
      : provLower.includes("anthropic")
        ? fg(LOGO_CORAL, provider)
        : provLower.includes("google")
          ? fg(LOGO_BLUE, provider)
          : themeFg("success", provider);

  const modelStyled = themeFg("text", modelId);
  return providerStyled
    ? `${providerStyled}${themeFg("dim", "/")}${modelStyled}`
    : modelStyled;
}

/**
 * Pure renderer for the colorful `gio-dev` status bar footer with detailed Git indicators.
 * Always guarantees every line fits strictly within `width` columns.
 */
export function renderGioFooterLines(
  width: number,
  snapshot: GioFooterSnapshot,
  themeFg: (color: ThemeColor, text: string) => string,
): string[] {
  const safeWidth = Math.max(20, Math.floor(width));
  const mode = snapshot.colorMode ?? "truecolor";
  const fg = (c: ReturnType<typeof rgbColor>, t: string) =>
    `${foregroundAnsi(c, mode)}${t}${RESET}`;

  const sep = themeFg("dim", " · ");

  // Right-side segments: model, thinking, context bar, tokens
  const rightParts: string[] = [];

  const modelPart = styleProviderModel(
    snapshot.provider,
    snapshot.modelId,
    mode,
    themeFg,
  );
  if (modelPart) rightParts.push(modelPart);

  if (snapshot.thinkingLevel && snapshot.thinkingLevel !== "off") {
    rightParts.push(fg(LOGO_YELLOW, `✦ ${snapshot.thinkingLevel}`));
  }

  if (snapshot.contextPercent !== undefined && (snapshot.contextWindow ?? 0) > 0) {
    const barWidth = safeWidth >= 90 ? 8 : 5;
    rightParts.push(renderContextBar(snapshot.contextPercent, barWidth, themeFg));
  }

  if (
    safeWidth >= 100 &&
    ((snapshot.inputTokens ?? 0) > 0 || (snapshot.outputTokens ?? 0) > 0)
  ) {
    const inStr = formatTokenCount(snapshot.inputTokens ?? 0);
    const outStr = formatTokenCount(snapshot.outputTokens ?? 0);
    rightParts.push(themeFg("muted", `↑${inStr} ↓${outStr}`));
  }

  const rightText = rightParts.join(sep);
  const rightVis = visibleWidth(rightText);

  // Left-side segments: cwd (logo blue) + git branch (coral) + git counters ([+2 !3 ?1 ↑1])
  const resolvedBranch =
    snapshot.gitStatus?.branch ??
    (snapshot.gitStatus?.detached
      ? `HEAD${snapshot.gitStatus.oid ? `@${snapshot.gitStatus.oid}` : ""}`
      : snapshot.gitBranch ?? null);

  const gitBadges = renderGitIndicators(snapshot.gitStatus, themeFg);
  const branchText = resolvedBranch
    ? fg(LOGO_CORAL, `⎇ ${truncateToWidth(resolvedBranch, 20, "…")}`)
    : "";
  const gitSegment = [branchText, gitBadges].filter(Boolean).join(" ");

  const leftBudget = Math.max(8, safeWidth - rightVis - 3);
  const gitVis = gitSegment ? visibleWidth(gitSegment) + 3 : 0;
  const cwdBudget = Math.max(6, leftBudget - gitVis);
  const cwdText = fg(LOGO_BLUE, compactPath(shortenCwd(snapshot.cwd), cwdBudget));
  const leftText = gitSegment ? `${cwdText}${sep}${gitSegment}` : cwdText;

  let row1: string;
  if (visibleWidth(leftText) + 2 + rightVis <= safeWidth) {
    const pad = " ".repeat(safeWidth - visibleWidth(leftText) - rightVis);
    row1 = `${leftText}${pad}${rightText}`;
  } else {
    row1 = truncateToWidth(
      rightText ? `${leftText}${sep}${rightText}` : leftText,
      safeWidth,
      "…",
    );
  }

  const rows: string[] = [truncateToWidth(row1, safeWidth, "…")];

  // Row 2: extension statuses styled in mauve/blue accents
  if (snapshot.extensionStatuses.length > 0) {
    const statusPills = snapshot.extensionStatuses.map(([key, value], idx) => {
      const badgeColor = idx % 2 === 0 ? OUTPUT_MAUVE : LOGO_BLUE;
      const cleanVal = value.trim();
      return cleanVal.toLowerCase().startsWith(key.toLowerCase())
        ? fg(badgeColor, cleanVal)
        : `${fg(badgeColor, key)} ${themeFg("muted", cleanVal)}`;
    });
    rows.push(truncateToWidth(statusPills.join(sep), safeWidth, "…"));
  }

  return rows;
}

function getThemeColorMode(theme: Theme): TerminalColorMode {
  const candidate = (theme as unknown as { getColorMode?: () => TerminalColorMode })
    .getColorMode?.();
  return candidate ?? "truecolor";
}

function collectSessionTokens(ctx: ExtensionContext): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      const usage = entry.message.usage;
      if (usage) {
        input += usage.input ?? 0;
        output += usage.output ?? 0;
      }
    }
  }
  return { input, output };
}

/**
 * Installs the colorful `gio-dev` custom status bar footer on Pi.
 */
export function applyGioFooter(
  ctx: ExtensionContext,
  options: {
    getThinkingLevel: () => string | undefined;
    getGitStatus: () => DetailedGitStatus | null;
    onRefreshGit: () => void;
    onTuiReady?: (tui: { requestRender: () => void }) => void;
  },
): void {
  if (ctx.mode !== "tui") return;

  ctx.ui.setFooter((tui, theme, footerData) => {
    options.onTuiReady?.(tui);
    const unsub = footerData.onBranchChange(() => {
      options.onRefreshGit();
      tui.requestRender();
    });
    return {
      render(width: number): string[] {
        const usage = ctx.getContextUsage();
        const tokens = collectSessionTokens(ctx);
        const statuses = Array.from(footerData.getExtensionStatuses().entries());
        return renderGioFooterLines(
          width,
          {
            cwd: ctx.cwd,
            gitBranch: footerData.getGitBranch(),
            gitStatus: options.getGitStatus(),
            provider: ctx.model?.provider,
            modelId: ctx.model?.id,
            thinkingLevel: options.getThinkingLevel(),
            contextPercent: usage?.percent ?? undefined,
            contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow,
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            extensionStatuses: statuses,
            colorMode: getThemeColorMode(theme),
          },
          (color, text) => theme.fg(color, text),
        );
      },
      invalidate() {},
      dispose() {
        unsub();
      },
    };
  });
}
