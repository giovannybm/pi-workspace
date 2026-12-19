import {
  backgroundAnsi,
  foregroundAnsi,
  isAppleTerminalSession,
  rgbColor,
  truncateToWidth,
  visibleWidth,
  type Color,
  type TerminalColorMode,
} from "@earendil-works/pi-tui";

const RESET = "\x1b[0m";

// Pi's brand pixel-logo palette (matches Pi 1.8.0's built-in pi-logo.ts)
export const PI_CORAL = rgbColor(228, 138, 122);
export const PI_BLUE = rgbColor(79, 142, 179);
export const PI_YELLOW = rgbColor(234, 182, 93);

/**
 * 6px-tall (3 terminal half-block rows) crisp geometric pixel bitmap for "gio.dev".
 */
const PIXEL_GLYPHS: Record<string, readonly string[]> = {
  g: [".###", "#...", "#.##", "#..#", ".###", "...."],
  i: ["#", "#", "#", "#", "#", "."],
  o: [".##.", "#..#", "#..#", "#..#", ".##.", "...."],
  ".": [".", ".", ".", ".", "#", "."],
  d: ["###.", "#..#", "#..#", "#..#", "###.", "...."],
  e: ["####", "#...", "###.", "#...", "####", "...."],
  v: ["#...#", "#...#", "#...#", ".#.#.", "..#..", "....."],
};

type SegmentTone = "coral" | "yellow" | "blue";

function colorForChar(ch: string, index: number): SegmentTone {
  if (ch === ".") return "yellow";
  return index < 3 ? "coral" : "blue";
}

function resolveColor(tone: SegmentTone): Color {
  switch (tone) {
    case "coral":
      return PI_CORAL;
    case "yellow":
      return PI_YELLOW;
    case "blue":
      return PI_BLUE;
  }
}

/**
 * Renders `gio.dev` as 3 lines of half-block (`▀`, `▄`, `█`) pixel art
 * colored with Pi's signature coral / yellow / blue palette.
 */
export function renderGioDevPixelArt(mode: TerminalColorMode = "truecolor"): {
  lines: [string, string, string];
  width: number;
} {
  const word = "gio.dev";
  const grid: Array<Array<SegmentTone | null>> = Array.from({ length: 6 }, () => []);

  for (let charIdx = 0; charIdx < word.length; charIdx += 1) {
    const ch = word[charIdx]!;
    const glyph = PIXEL_GLYPHS[ch];
    if (!glyph) continue;
    const tone = colorForChar(ch, charIdx);

    for (let r = 0; r < 6; r += 1) {
      if (charIdx > 0) {
        grid[r]!.push(null);
      }
      const rowStr = glyph[r]!;
      for (let c = 0; c < rowStr.length; c += 1) {
        grid[r]!.push(rowStr[c] === "#" ? tone : null);
      }
    }
  }

  const totalCols = grid[0]?.length ?? 0;
  const fg = (tone: SegmentTone) => foregroundAnsi(resolveColor(tone), mode);
  const bg = (tone: SegmentTone) => backgroundAnsi(resolveColor(tone), mode);

  const out: string[] = [];
  for (let r = 0; r < 6; r += 2) {
    let line = "";
    for (let c = 0; c < totalCols; c += 1) {
      const top = grid[r]![c];
      const bot = grid[r + 1]![c];
      if (top && bot) {
        if (top === bot) {
          line += `${fg(top)}█${RESET}`;
        } else {
          line += `${fg(top)}${bg(bot)}▀${RESET}`;
        }
      } else if (top) {
        line += `${fg(top)}▀${RESET}`;
      } else if (bot) {
        line += `${fg(bot)}▄${RESET}`;
      } else {
        line += " ";
      }
    }
    out.push(line);
  }

  return {
    lines: [out[0] ?? "", out[1] ?? "", out[2] ?? ""],
    width: totalCols,
  };
}

/**
 * Renders Pi's authentic 4x2 half-block pixel logo (3 lines padded so it aligns cleanly
 * beside the 3-line `gio.dev` pixel art). Falls back to the colored `Pi` wordmark on
 * Apple Terminal where half-blocks misalign across rows.
 */
export function renderPiPixelLogo(
  mode: TerminalColorMode = "truecolor",
  forceHalfBlocks?: boolean,
): {
  lines: [string, string, string];
  width: number;
} {
  const useHalfBlocks = forceHalfBlocks ?? !isAppleTerminalSession();
  const fg = (color: Color) => foregroundAnsi(color, mode);

  if (!useHalfBlocks) {
    const wordmark = `${fg(PI_CORAL)}P${RESET}${fg(PI_YELLOW)}i${RESET}`;
    return {
      lines: [wordmark, "  ", "  "],
      width: 2,
    };
  }

  const top = `${fg(PI_CORAL)}${backgroundAnsi(PI_BLUE, mode)}▀${RESET}${fg(PI_CORAL)}▀█${RESET} `;
  const bottom = `${fg(PI_BLUE)}█▀${RESET} ${fg(PI_YELLOW)}█${RESET}`;
  return {
    lines: [top, bottom, "    "],
    width: 4,
  };
}

export interface GioHeaderInfo {
  version: string;
  modelLabel?: string;
  cwdLabel: string;
  hintsLine: string;
  colorMode?: TerminalColorMode;
  forceHalfBlocks?: boolean;
  styleAccent?: (text: string) => string;
  styleMuted?: (text: string) => string;
  styleDim?: (text: string) => string;
}

/**
 * Builds the responsive 3-column header:
 *   `gio.dev    (pi info)       (pi logo)`
 *
 * Guarantees every output line fits strictly within `width` columns.
 */
export function renderGioDevHeader(width: number, info: GioHeaderInfo): string[] {
  const safeWidth = Math.max(20, Math.floor(width));
  const mode = info.colorMode ?? "truecolor";
  const accent = info.styleAccent ?? ((t: string) => t);
  const muted = info.styleMuted ?? ((t: string) => t);
  const dim = info.styleDim ?? ((t: string) => t);

  const wordmarkText = `${foregroundAnsi(PI_CORAL, mode)}gio${RESET}${foregroundAnsi(PI_YELLOW, mode)}.${RESET}${foregroundAnsi(PI_BLUE, mode)}dev${RESET}`;

  const versionPart = `${accent("Pi")} ${dim(`v${info.version}`)}`;
  const line1Raw = info.modelLabel
    ? `${versionPart} ${dim("·")} ${muted(info.modelLabel)}`
    : versionPart;
  const line2Raw = dim(info.hintsLine);
  const line3Raw = dim(info.cwdLabel);

  const useHalfBlocks = info.forceHalfBlocks ?? !isAppleTerminalSession();
  if (!useHalfBlocks || safeWidth < 42) {
    const piMark = renderPiPixelLogo(mode, false).lines[0];
    const compact = `${wordmarkText}  ${line1Raw}  ${piMark}`;
    return [truncateToWidth(compact, safeWidth), truncateToWidth(line2Raw, safeWidth)];
  }

  const gioArt = renderGioDevPixelArt(mode);
  const piLogo = renderPiPixelLogo(mode, true);

  const minGapLeft = 4;
  const minGapRight = 3;
  const minMiddle = 22;

  // Wide layout: `gio.dev    (pi info)       (pi logo)` on 3 aligned rows.
  if (safeWidth >= gioArt.width + minGapLeft + minMiddle + minGapRight + piLogo.width) {
    const middleBudget = safeWidth - gioArt.width - minGapLeft - minGapRight - piLogo.width;
    const middleLines = [
      truncateToWidth(line1Raw, middleBudget),
      truncateToWidth(line2Raw, middleBudget),
      truncateToWidth(line3Raw, middleBudget),
    ];

    const rows: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const left = gioArt.lines[i]!;
      const middle = middleLines[i]!;
      const right = piLogo.lines[i]!;
      const leftPad = " ".repeat(minGapLeft);
      const middleVis = visibleWidth(middle);
      const rightPadCount = Math.max(
        minGapRight,
        safeWidth - gioArt.width - minGapLeft - middleVis - piLogo.width,
      );
      const row = `${left}${leftPad}${middle}${" ".repeat(rightPadCount)}${right}`;
      rows.push(truncateToWidth(row, safeWidth));
    }
    return ["", ...rows, ""];
  }

  // Medium layout: `gio.dev` + `(pi logo)` on top, `(pi info)` compactly below.
  const topGap = Math.max(2, safeWidth - gioArt.width - piLogo.width);
  const topRows: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const row = `${gioArt.lines[i]!}${" ".repeat(topGap)}${piLogo.lines[i]!}`;
    topRows.push(truncateToWidth(row, safeWidth));
  }
  return [
    "",
    ...topRows,
    truncateToWidth(line1Raw, safeWidth),
    truncateToWidth(line2Raw, safeWidth),
    truncateToWidth(line3Raw, safeWidth),
    "",
  ];
}
