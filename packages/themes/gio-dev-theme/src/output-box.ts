import {
  Markdown,
  backgroundAnsi,
  foregroundAnsi,
  rgbColor,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Color,
  type MarkdownTheme,
  type TerminalColorMode,
} from "@earendil-works/pi-tui";
import { COPY_BUTTON_LABEL } from "./copy-buttons.ts";

const RESET = "\x1b[0m";

// Exact requested accent color #9c7ca5 + layered dark-mode card backgrounds derived from
// its exact OKHSL hue (318.7°), with zero border/pipeline characters.
export const OUTPUT_ACCENT_COLOR = rgbColor(156, 124, 165); // #9c7ca5
export const OUTPUT_TEXT_BG_COLOR = rgbColor(73, 50, 80); // #493250 (L=26%)
export const OUTPUT_CODE_HEADER_BG_COLOR = rgbColor(92, 63, 100); // #5c3f64 (distinct header bar)
export const OUTPUT_CODE_BG_COLOR = rgbColor(58, 39, 64); // #3a2740 (deeper code body)
export const OUTPUT_LANG_FG_COLOR = rgbColor(242, 232, 245); // crisp light mauve-white
export const OUTPUT_COPY_FG_COLOR = rgbColor(234, 182, 93); // Pi yellow for [Copy]

export interface MarkdownSegment {
  kind: "text" | "code";
  lang?: string;
  content: string;
}

export interface BoxAssistantOptions {
  colorMode?: TerminalColorMode;
  markdownTheme: MarkdownTheme;
  highlightCode?: (code: string, lang?: string) => string[];
  /** Suppresses `[Copy]` buttons while streaming unfinished output. */
  isStreaming?: boolean;
  /** Optional hook returning a zero-width APC marker for clickable `[Copy]` buttons. */
  createCopyMarker?: (text: string) => string;
}

/**
 * Splits a Markdown document into alternating top-level `text` and fenced `code` segments.
 * Handles unclosed fences gracefully while the assistant is still streaming.
 */
export function splitMarkdownSegments(markdown: string): MarkdownSegment[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const segments: MarkdownSegment[] = [];

  let textBuf: string[] = [];
  let inCode = false;
  let fenceChar = "`";
  let fenceLen = 3;
  let codeLang = "";
  let codeBuf: string[] = [];

  const flushText = () => {
    const joined = textBuf.join("\n").trim();
    textBuf = [];
    if (joined) {
      segments.push({ kind: "text", content: joined });
    }
  };

  const flushCode = () => {
    segments.push({
      kind: "code",
      lang: codeLang || undefined,
      content: codeBuf.join("\n"),
    });
    codeBuf = [];
    codeLang = "";
  };

  for (const line of lines) {
    if (!inCode) {
      const openMatch = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        flushText();
        inCode = true;
        fenceChar = openMatch[1]![0]!;
        fenceLen = openMatch[1]!.length;
        codeLang = (openMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
        continue;
      }
      textBuf.push(line);
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        flushCode();
        inCode = false;
        continue;
      }
      codeBuf.push(line);
    }
  }

  if (inCode) {
    flushCode();
  } else {
    flushText();
  }

  return segments;
}

function applyCardBackground(
  line: string,
  width: number,
  bgColor: Color,
  colorMode: TerminalColorMode,
): string {
  const bg = backgroundAnsi(bgColor, colorMode);
  const innerWidth = Math.max(1, width - 2);
  const clipped = truncateToWidth(line, innerWidth);
  const pad = Math.max(0, innerWidth - visibleWidth(clipped));
  // Re-apply the card background after any inner ANSI reset so syntax highlighting
  // never leaves dark gaps inside the card.
  const preserved = clipped.replace(/\x1b\[(?:0|49)?m/g, (match) => `${match}${bg}`);
  return `${bg} ${preserved}${" ".repeat(pad)} ${RESET}`;
}

function buildHeaderBarLine(
  width: number,
  bgColor: Color,
  colorMode: TerminalColorMode,
  leftStyled: string,
  copyPayload?: string,
  createCopyMarker?: (text: string) => string,
): string {
  const bg = backgroundAnsi(bgColor, colorMode);
  const innerWidth = Math.max(1, width - 2);

  const showCopy =
    copyPayload !== undefined && innerWidth >= COPY_BUTTON_LABEL.length + 2;

  if (!showCopy) {
    return applyCardBackground(leftStyled, width, bgColor, colorMode);
  }

  const marker = createCopyMarker ? createCopyMarker(copyPayload) : "";
  const copyBtn = `${marker}${foregroundAnsi(OUTPUT_COPY_FG_COLOR, colorMode)}${COPY_BUTTON_LABEL}${RESET}`;

  const leftBudget = Math.max(0, innerWidth - COPY_BUTTON_LABEL.length - 1);
  const clippedLeft = truncateToWidth(leftStyled, leftBudget);
  const gap = Math.max(1, innerWidth - visibleWidth(clippedLeft) - COPY_BUTTON_LABEL.length);

  const combined = `${clippedLeft}${" ".repeat(gap)}${copyBtn}`;
  const preserved = combined.replace(/\x1b\[(?:0|49)?m/g, (match) => `${match}${bg}`);
  return `${bg} ${preserved} ${RESET}`;
}

function buildTextCard(
  bodyLines: string[],
  width: number,
  colorMode: TerminalColorMode,
  rawText: string,
  options: BoxAssistantOptions,
): string[] {
  const innerWidth = Math.max(4, width - 2);
  const bg = backgroundAnsi(OUTPUT_TEXT_BG_COLOR, colorMode);
  const emptyBgLine = `${bg}${" ".repeat(width)}${RESET}`;
  const out: string[] = [];

  // Put [Copy] cleanly at the top-right when not streaming (or a clean top padding bar while streaming).
  if (!options.isStreaming && options.createCopyMarker && width >= COPY_BUTTON_LABEL.length + 6) {
    out.push(
      buildHeaderBarLine(
        width,
        OUTPUT_TEXT_BG_COLOR,
        colorMode,
        "",
        rawText,
        options.createCopyMarker,
      ),
    );
  } else {
    out.push(emptyBgLine);
  }

  const normalizedLines = bodyLines.length > 0 ? bodyLines : [""];
  for (const rawLine of normalizedLines) {
    const wrapped =
      visibleWidth(rawLine) > innerWidth
        ? wrapTextWithAnsi(rawLine, innerWidth)
        : [rawLine];
    for (const part of wrapped) {
      out.push(applyCardBackground(part, width, OUTPUT_TEXT_BG_COLOR, colorMode));
    }
  }

  out.push(emptyBgLine);
  return out;
}

function buildCodeCard(
  bodyLines: string[],
  width: number,
  colorMode: TerminalColorMode,
  lang: string | undefined,
  rawCode: string,
  options: BoxAssistantOptions,
): string[] {
  const innerWidth = Math.max(4, width - 2);
  const bodyBg = backgroundAnsi(OUTPUT_CODE_BG_COLOR, colorMode);
  const emptyCodeLine = `${bodyBg}${" ".repeat(width)}${RESET}`;

  // Distinct header bar separating the language label (left) and [Copy] button (right)
  // from the code body below!
  const langName = lang?.trim() || "code";
  const langStyled = `\x1b[1m${foregroundAnsi(OUTPUT_LANG_FG_COLOR, colorMode)}${langName}${RESET}`;
  const headerBar = buildHeaderBarLine(
    width,
    OUTPUT_CODE_HEADER_BG_COLOR,
    colorMode,
    langStyled,
    !options.isStreaming ? rawCode : undefined,
    options.createCopyMarker,
  );

  const out: string[] = [headerBar, emptyCodeLine];

  const normalizedLines = bodyLines.length > 0 ? bodyLines : [""];
  for (const rawLine of normalizedLines) {
    const wrapped =
      visibleWidth(rawLine) > innerWidth
        ? wrapTextWithAnsi(rawLine, innerWidth)
        : [rawLine];
    for (const part of wrapped) {
      out.push(applyCardBackground(part, width, OUTPUT_CODE_BG_COLOR, colorMode));
    }
  }

  out.push(emptyCodeLine);
  return out;
}

function escapeEmbeddedHtmlComments(line: string): string {
  return line.replaceAll("<!--", "<\u200b!--");
}

function renderCodeSegmentLines(
  segment: MarkdownSegment,
  options: BoxAssistantOptions,
): string[] {
  if (options.highlightCode) {
    try {
      return options.highlightCode(segment.content, segment.lang);
    } catch {
      // Fall back to plain codeBlock styling.
    }
  }
  return segment.content.split("\n").map((line) => options.markdownTheme.codeBlock(line));
}

function renderTextSegmentLines(
  segment: MarkdownSegment,
  innerWidth: number,
  options: BoxAssistantOptions,
): string[] {
  const md = new Markdown(segment.content, 0, 0, options.markdownTheme);
  const rendered = [...md.render(innerWidth)];
  while (rendered.length > 1 && rendered[rendered.length - 1]?.trim() === "") {
    rendered.pop();
  }
  return rendered;
}

/**
 * Renders assistant `text` and `code` segments inside clean, borderless `#9c7ca5`-toned
 * background cards:
 * - Code blocks have a separated top bar (`lang` on left, clickable `[Copy]` on top-right)
 *   and a distinct deeper background for the code body with zero pipeline characters.
 * - Text blocks have a clean `#9c7ca5`-tinted background card with top-right `[Copy]`.
 */
export function boxAssistantMarkdown(
  markdown: string,
  availableWidth: number,
  options: BoxAssistantOptions,
): string {
  const trimmed = markdown.trim();
  if (!trimmed || availableWidth < 12) {
    return markdown;
  }

  const segments = splitMarkdownSegments(trimmed);
  if (segments.length === 0) {
    return markdown;
  }

  const cardWidth = Math.max(12, Math.floor(availableWidth));
  const innerWidth = Math.max(4, cardWidth - 2);
  const colorMode = options.colorMode ?? "truecolor";

  const blocks: string[] = [];

  for (const segment of segments) {
    const isCode = segment.kind === "code";
    const bodyLines = isCode
      ? renderCodeSegmentLines(segment, options)
      : renderTextSegmentLines(segment, innerWidth, options);

    const cardLines = isCode
      ? buildCodeCard(
          bodyLines,
          cardWidth,
          colorMode,
          segment.lang,
          segment.content,
          options,
        )
      : buildTextCard(bodyLines, cardWidth, colorMode, segment.content, options);

    blocks.push(
      cardLines.map((line) => `<!---->${escapeEmbeddedHtmlComments(line)}`).join("\n"),
    );
  }

  return blocks.join("\n\n");
}
