import path from "node:path";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { formatDurationCompact } from "./telemetry.ts";

const COMPACT_TOOL_NAMES = new Set([
  "read",
  "edit",
  "write",
  "bash",
  "grep",
  "find",
  "ls",
]);

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

function shortenPath(rawPath: unknown, cwd: string): string {
  if (typeof rawPath !== "string" || !rawPath) return "";
  if (cwd && rawPath.startsWith(cwd)) {
    const rel = path.relative(cwd, rawPath);
    return rel || ".";
  }
  return rawPath;
}

function firstTextContent(result: { content?: Array<{ type: string; text?: string }> }): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

function countDiffLines(diffText: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

/**
 * Formats the concise target label for a built-in Pi tool call:
 * e.g. `Read(src/index.ts:1-80)`, `Edit(src/footer.ts)`, `Bash(pnpm test)`.
 */
export function formatCompactToolCallTitle(
  toolName: string,
  args: Record<string, unknown> | undefined,
  cwd: string,
): { label: string; target: string } {
  const a = args ?? {};
  switch (toolName) {
    case "read": {
      const p = shortenPath(a.path, cwd);
      const offset = typeof a.offset === "number" ? a.offset : undefined;
      const limit = typeof a.limit === "number" ? a.limit : undefined;
      const range =
        offset !== undefined && limit !== undefined
          ? `:${offset}-${offset + limit - 1}`
          : offset !== undefined
            ? `:${offset}+`
            : limit !== undefined
              ? `:1-${limit}`
              : "";
      return { label: "Read", target: `${p}${range}` };
    }
    case "edit":
      return { label: "Edit", target: shortenPath(a.path, cwd) };
    case "write":
      return { label: "Write", target: shortenPath(a.path, cwd) };
    case "bash": {
      const cmd = typeof a.command === "string" ? a.command.replace(/\s+/g, " ").trim() : "";
      return { label: "Bash", target: truncateToWidth(cmd, 64, "…") };
    }
    case "grep": {
      const pat = typeof a.pattern === "string" ? `"${truncateToWidth(a.pattern, 32, "…")}"` : "";
      const p = a.path ? ` in ${shortenPath(a.path, cwd)}` : "";
      return { label: "Grep", target: `${pat}${p}` };
    }
    case "find": {
      const pat = typeof a.pattern === "string" ? a.pattern : "";
      const p = a.path ? ` in ${shortenPath(a.path, cwd)}` : "";
      return { label: "Find", target: `${pat}${p}` };
    }
    case "ls":
      return { label: "List", target: shortenPath(a.path, cwd) || "." };
    default:
      return { label: toolName, target: "" };
  }
}

/**
 * Summarizes a tool result into a compact 1-line badge (line counts, +/- diff, exit state).
 */
export function formatCompactToolSummary(
  toolName: string,
  result: { content?: Array<{ type: string; text?: string }>; details?: unknown },
  isError: boolean,
  durationMs: number | undefined,
): string {
  const text = firstTextContent(result);
  const details = (result.details ?? {}) as Record<string, unknown>;
  const parts: string[] = [];

  if (isError) {
    const firstLine = text.split("\n").find((l) => l.trim()) ?? "error";
    parts.push(`error: ${truncateToWidth(firstLine.trim(), 56, "…")}`);
  } else {
    switch (toolName) {
      case "read": {
        const hasImage = result.content?.some((c) => c.type === "image");
        if (hasImage) {
          parts.push("image");
        } else {
          const lines = text ? text.split("\n").length : 0;
          parts.push(`${lines} ${lines === 1 ? "line" : "lines"}`);
        }
        break;
      }
      case "edit": {
        const diff = typeof details.diff === "string" ? details.diff : "";
        if (diff) {
          const { added, removed } = countDiffLines(diff);
          parts.push(`+${added} -${removed}`);
        } else {
          parts.push("updated");
        }
        break;
      }
      case "write": {
        const lines = text ? text.split("\n").length : 0;
        parts.push(lines > 0 ? `${lines} lines` : "written");
        break;
      }
      case "bash": {
        const nonEmpty = text.split("\n").filter((l) => l.trim()).length;
        parts.push(nonEmpty > 0 ? `ok · ${nonEmpty} lines` : "ok");
        break;
      }
      case "grep":
      case "find":
      case "ls": {
        const count = text.split("\n").filter((l) => l.trim()).length;
        parts.push(`${count} ${count === 1 ? "item" : "items"}`);
        break;
      }
      default:
        parts.push("ok");
    }
  }

  if (durationMs !== undefined && durationMs > 0) {
    parts.push(formatDurationCompact(durationMs));
  }

  return parts.join(" · ");
}

function buildCompactLine(
  toolName: string,
  args: Record<string, unknown> | undefined,
  theme: Theme,
  cwd: string,
  status: "running" | "ok" | "error",
  summary: string,
  expanded: boolean,
): string {
  const dot =
    status === "running"
      ? theme.fg("warning", "●")
      : status === "error"
        ? theme.fg("error", "●")
        : theme.fg("success", "●");

  const { label, target } = formatCompactToolCallTitle(toolName, args, cwd);
  const title = `${theme.fg("toolTitle", theme.bold(label))}${target ? `${theme.fg("dim", "(")}${theme.fg("accent", target)}${theme.fg("dim", ")")}` : ""}`;
  const summaryStyled =
    status === "error"
      ? theme.fg("error", summary)
      : status === "running"
        ? theme.fg("warning", summary)
        : theme.fg("muted", summary);

  const hint = expanded ? "" : ` ${theme.fg("dim", "▸")}`;
  return `${dot} ${title} ${theme.fg("dim", "·")} ${summaryStyled}${hint}`;
}

function renderExpandedDetails(
  toolName: string,
  result: { content?: Array<{ type: string; text?: string }>; details?: unknown },
  theme: Theme,
): string[] {
  const details = (result.details ?? {}) as Record<string, unknown>;
  const lines: string[] = [];

  if (toolName === "edit" && typeof details.diff === "string" && details.diff.trim()) {
    const diffLines = details.diff.split("\n");
    const limit = 40;
    for (const dl of diffLines.slice(0, limit)) {
      if (dl.startsWith("+") && !dl.startsWith("+++")) {
        lines.push(`  ${theme.fg("toolDiffAdded", dl)}`);
      } else if (dl.startsWith("-") && !dl.startsWith("---")) {
        lines.push(`  ${theme.fg("toolDiffRemoved", dl)}`);
      } else {
        lines.push(`  ${theme.fg("toolDiffContext", dl)}`);
      }
    }
    if (diffLines.length > limit) {
      lines.push(`  ${theme.fg("dim", `… ${diffLines.length - limit} more diff lines`)}`);
    }
    return lines;
  }

  const text = firstTextContent(result);
  if (!text.trim()) return lines;

  const contentLines = text.split("\n");
  const limit = 30;
  for (const cl of contentLines.slice(0, limit)) {
    lines.push(`  ${theme.fg("toolOutput", cl)}`);
  }
  if (contentLines.length > limit) {
    lines.push(`  ${theme.fg("dim", `… ${contentLines.length - limit} more lines`)}`);
  }
  return lines;
}

/**
 * Registers a non-invasive compact tool renderer for Pi's built-in tools
 * (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`):
 * - Collapsed (default): 1 clean line (`● Read(path) · 80 lines · 12ms ▸`)
 * - Expanded (click or Ctrl+O): full diff or output preview below the summary line.
 */
export function registerCompactToolRenderer(
  pi: ExtensionAPI,
  isCompactEnabled: () => boolean,
): void {
  pi.registerToolRenderer((toolName, next) => {
    if (!isCompactEnabled() || !COMPACT_TOOL_NAMES.has(toolName)) {
      return next();
    }

    return {
      renderShell: "self",
      renderCall(args, theme, context): Component {
        // Once the final result exists, renderResult draws the unified 1-line row
        // (prevents duplicate call + result lines when collapsed).
        if (!context.isPartial && context.durationMs !== undefined) {
          return EMPTY_COMPONENT;
        }
        const padX = context.outputPad ?? 1;
        const line = buildCompactLine(
          toolName,
          args as Record<string, unknown> | undefined,
          theme,
          context.cwd,
          "running",
          "running…",
          context.expanded,
        );
        return new Text(line, padX, 0);
      },

      renderResult(result, options, theme, context): Component {
        const padX = context.outputPad ?? 1;
        const status = options.isPartial
          ? "running"
          : context.isError
            ? "error"
            : "ok";
        const summary = options.isPartial
          ? "running…"
          : formatCompactToolSummary(
              toolName,
              result,
              context.isError,
              context.durationMs,
            );

        const headerLine = buildCompactLine(
          toolName,
          context.args as Record<string, unknown> | undefined,
          theme,
          context.cwd,
          status,
          summary,
          options.expanded,
        );

        if (!options.expanded) {
          return new Text(headerLine, padX, 0);
        }

        const detailLines = renderExpandedDetails(toolName, result, theme);
        const combined =
          detailLines.length > 0
            ? `${headerLine}\n${detailLines.join("\n")}`
            : headerLine;
        return new Text(combined, padX, 0);
      },
    };
  });
}
