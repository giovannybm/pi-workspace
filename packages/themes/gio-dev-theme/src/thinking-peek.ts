import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ThinkingPeekMode = "off" | 1 | 2;

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const MAX_LINE_CHARS = 78;

function truncatePlain(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Formats the live tail (last 1 or 2 non-empty lines) of streamed reasoning
 * for Pi's hidden-thinking placeholder label.
 */
export function formatThinkingPeek(
  buffer: string,
  maxLines: 1 | 2,
  phase: "thinking" | "done",
  frameIndex: number = 0,
): string | undefined {
  const cleanLines = buffer
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);

  if (cleanLines.length === 0) return undefined;

  const tail = cleanLines.slice(-maxLines).map((line) => truncatePlain(line, MAX_LINE_CHARS));
  if (phase === "done") {
    const last = tail[tail.length - 1] ?? "";
    return `✦ thought ✓ ${last}`;
  }

  const spinner = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length]!;
  if (tail.length === 1) {
    return `✦ think ${spinner} ${tail[0]!}`;
  }
  return `✦ think ${spinner} ${tail[0]!}\n          ${tail[1]!}`;
}

/**
 * Updates Pi's hidden-thinking label live while reasoning streams, then
 * restores Pi's built-in label once the run settles.
 */
export class ThinkingPeekController {
  private mode: ThinkingPeekMode = 2;
  private buffer = "";
  private frame = 0;
  private active = false;

  getMode(): ThinkingPeekMode {
    return this.mode;
  }

  setMode(mode: ThinkingPeekMode, ctx?: ExtensionContext): void {
    this.mode = mode;
    if (mode === "off" && ctx?.hasUI) {
      ctx.ui.setHiddenThinkingLabel(undefined);
    }
  }

  reset(ctx?: ExtensionContext): void {
    this.buffer = "";
    this.frame = 0;
    this.active = false;
    if (ctx?.hasUI) {
      ctx.ui.setHiddenThinkingLabel(undefined);
    }
  }

  onMessageStart(): void {
    this.buffer = "";
    this.frame = 0;
    this.active = false;
  }

  onAssistantEvent(event: AssistantMessageEvent, ctx: ExtensionContext): void {
    if (this.mode === "off" || !ctx.hasUI) return;

    if (event.type === "thinking_delta") {
      this.active = true;
      this.buffer += event.delta;
      // Keep only a bounded trailing window in memory.
      if (this.buffer.length > 4000) {
        this.buffer = this.buffer.slice(-2000);
      }
      this.frame += 1;
      const label = formatThinkingPeek(this.buffer, this.mode, "thinking", this.frame);
      if (label) {
        ctx.ui.setHiddenThinkingLabel(label);
      }
      return;
    }

    if ((event.type === "text_start" || event.type === "text_delta") && this.active) {
      this.active = false;
      const label = formatThinkingPeek(this.buffer, 1, "done");
      if (label) {
        ctx.ui.setHiddenThinkingLabel(label);
      }
    }
  }

  onSettled(ctx: ExtensionContext): void {
    this.reset(ctx);
  }
}
