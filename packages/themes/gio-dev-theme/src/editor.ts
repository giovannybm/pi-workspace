import {
  CustomEditor,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

const OUTER_MARGIN = 2; // Horizontal outer breathing room on each side
const INNER_FRAME_CHROME = 4; // "│ " + " │"

function isHorizontalBorderLine(line: string): boolean {
  const plain = stripTerminalSequences(line).trim();
  if (!plain) return false;
  return plain.startsWith("─") || plain.endsWith("─");
}

function findBottomBorderIndex(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    if (isHorizontalBorderLine(lines[i] ?? "")) {
      return i;
    }
  }
  return -1;
}

function padToWidth(content: string, width: number): string {
  const clipped = truncateToWidth(content, Math.max(0, width), "");
  const pad = Math.max(0, width - visibleWidth(clipped));
  return `${clipped}${" ".repeat(pad)}`;
}

function buildRoundedBorder(
  frameWidth: number,
  kind: "top" | "bottom",
  paint: (text: string) => string,
  sourceLine?: string,
): string {
  const leftCorner = kind === "top" ? "╭" : "╰";
  const rightCorner = kind === "top" ? "╮" : "╯";

  if (frameWidth < 4) {
    return paint(truncateToWidth(`${leftCorner}${rightCorner}`, frameWidth, ""));
  }

  // Preserve scroll-overflow hint (`↑ N more` / `↓ N more`) if present on Pi's source border.
  const plain = sourceLine ? stripTerminalSequences(sourceLine) : "";
  const scrollMatch = plain.match(/([↑↓]\s+\d+\s+more)/);
  if (scrollMatch) {
    const label = ` ${scrollMatch[1]} `;
    const inner = frameWidth - 2;
    const labelW = visibleWidth(label);
    if (labelW + 4 <= inner) {
      const leftDash = 2;
      const rightDash = Math.max(1, inner - leftDash - labelW);
      return paint(
        `${leftCorner}${"─".repeat(leftDash)}${label}${"─".repeat(rightDash)}${rightCorner}`,
      );
    }
  }

  return paint(`${leftCorner}${"─".repeat(frameWidth - 2)}${rightCorner}`);
}

/**
 * Pure frame decorator that wraps Pi's editor lines in an outer horizontal margin
 * and rounded corners (`╭───╮`, `│ ... │`, `╰───╯`).
 */
export function frameEditorLines(
  baseLines: readonly string[],
  totalWidth: number,
  paintBorder: (text: string) => string,
  marginX: number = OUTER_MARGIN,
): string[] {
  const effectiveMargin = totalWidth >= 32 ? marginX : 0;
  const frameWidth = totalWidth - effectiveMargin * 2;
  const innerWidth = frameWidth - INNER_FRAME_CHROME;

  if (frameWidth < 10 || innerWidth < 4) {
    return [...baseLines];
  }

  const bottomIdx = findBottomBorderIndex(baseLines);
  if (bottomIdx <= 1 || !isHorizontalBorderLine(baseLines[0] ?? "")) {
    return [...baseLines];
  }

  const margin = " ".repeat(effectiveMargin);
  const rail = paintBorder("│");
  const out: string[] = [];

  out.push(
    `${margin}${buildRoundedBorder(frameWidth, "top", paintBorder, baseLines[0])}`,
  );

  for (let i = 1; i < bottomIdx; i += 1) {
    const line = baseLines[i] ?? "";
    out.push(`${margin}${rail} ${padToWidth(line, innerWidth)} ${rail}`);
  }

  out.push(
    `${margin}${buildRoundedBorder(frameWidth, "bottom", paintBorder, baseLines[bottomIdx])}`,
  );

  // Preserve autocomplete dropdown lines rendered below the bottom border.
  for (let i = bottomIdx + 1; i < baseLines.length; i += 1) {
    const extra = baseLines[i] ?? "";
    out.push(truncateToWidth(`${margin}${extra}`, totalWidth, ""));
  }

  return out;
}

/**
 * Custom Pi prompt editor with breathing outer margin and rounded corners
 * colored by Pi's active editor border color (logo blue `#4f8eb3` in `gio-dev`).
 */
export class GioRoundedEditor extends CustomEditor {
  private lastMargin = OUTER_MARGIN;
  private lastFramed = false;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    keybindings: KeybindingsManager,
    _theme?: Theme,
  ) {
    super(tui, editorTheme, keybindings, { embedWorkingStatus: false });
  }

  override render(width: number): string[] {
    const effectiveMargin = width >= 32 ? OUTER_MARGIN : 0;
    const frameWidth = width - effectiveMargin * 2;
    const innerWidth = frameWidth - INNER_FRAME_CHROME;

    if (frameWidth < 10 || innerWidth < 4) {
      this.lastMargin = 0;
      this.lastFramed = false;
      return super.render(width);
    }

    const baseLines = super.render(innerWidth);
    const framed = frameEditorLines(
      baseLines,
      width,
      (text) => this.borderColor(text),
      effectiveMargin,
    );
    this.lastMargin = effectiveMargin;
    this.lastFramed = framed.length > 0 && stripTerminalSequences(framed[0] ?? "").trimStart().startsWith("╭");
    return framed;
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.lastFramed) {
      return super.handleMouse(event);
    }
    const xOffset = this.lastMargin + 2; // outer margin + "│ "
    const adjusted: TuiMouseEvent = {
      ...event,
      x: Math.max(0, event.x - xOffset),
    };
    return super.handleMouse(adjusted);
  }
}
