import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { formatTokenCount } from "./footer.ts";

export interface TurnTelemetrySummary {
  durationMs: number;
  generationMs: number;
  ttftMs?: number;
  tokensPerSec?: number;
  estimatedTps: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  turns: number;
}

export function formatDurationCompact(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return `${mins}m ${remSec}s`;
}

/**
 * Formats a concise single-line turn telemetry notification:
 * e.g. `⚡ 48.2 tok/s · TTFT 1.1s · 6.4s · ↑1.8k ↓310`
 */
export function formatTurnTelemetry(summary: TurnTelemetrySummary): string {
  const parts: string[] = [];

  if (summary.tokensPerSec !== undefined && summary.tokensPerSec > 0) {
    const prefix = summary.estimatedTps ? "~" : "";
    parts.push(`⚡ ${prefix}${summary.tokensPerSec.toFixed(1)} tok/s`);
  }

  if (summary.ttftMs !== undefined) {
    parts.push(`TTFT ${formatDurationCompact(summary.ttftMs)}`);
  }

  parts.push(formatDurationCompact(summary.durationMs));

  if (summary.inputTokens > 0 || summary.outputTokens > 0) {
    parts.push(
      `↑${formatTokenCount(summary.inputTokens)} ↓${formatTokenCount(summary.outputTokens)}`,
    );
  }

  if (summary.cacheReadTokens > 0 && summary.inputTokens > 0) {
    const cachePct = Math.min(
      100,
      Math.round((summary.cacheReadTokens / (summary.inputTokens + summary.cacheReadTokens)) * 100),
    );
    if (cachePct > 0) {
      parts.push(`cache ${cachePct}%`);
    }
  }

  return parts.join(" · ");
}

/**
 * Tracks per-run LLM generation timing (TTFT, active generation ms excluding tool pauses,
 * token counts, and throughput in tok/s).
 */
export class TurnTelemetryTracker {
  private runStartMs: number | null = null;
  private turnStartMs: number | null = null;
  private activeGenStartMs: number | null = null;
  private firstTokenMs: number | null = null;
  private generationMs = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private streamedChars = 0;
  private turns = 0;

  onAgentStart(now: number = Date.now()): void {
    this.runStartMs = now;
    this.turnStartMs = now;
    this.activeGenStartMs = now;
    this.firstTokenMs = null;
    this.generationMs = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheReadTokens = 0;
    this.streamedChars = 0;
    this.turns = 0;
  }

  onTurnStart(now: number = Date.now()): void {
    if (this.runStartMs === null) {
      this.onAgentStart(now);
      return;
    }
    this.turnStartMs = now;
    this.activeGenStartMs = now;
  }

  onAssistantEvent(event: AssistantMessageEvent, now: number = Date.now()): void {
    if (this.runStartMs === null) {
      this.onAgentStart(now);
    }
    if (event.type === "text_delta" || event.type === "thinking_delta") {
      if (this.firstTokenMs === null) {
        const origin = this.turnStartMs ?? this.runStartMs ?? now;
        this.firstTokenMs = Math.max(0, now - origin);
      }
      this.streamedChars += event.delta.length;
    }
  }

  onAssistantMessageEnd(message: AssistantMessage, now: number = Date.now()): void {
    if (this.runStartMs === null) return;
    this.turns += 1;

    if (this.activeGenStartMs !== null) {
      this.generationMs += Math.max(0, now - this.activeGenStartMs);
      this.activeGenStartMs = null;
    }

    if (message.usage) {
      this.inputTokens += message.usage.input ?? 0;
      this.outputTokens += message.usage.output ?? 0;
      this.cacheReadTokens += message.usage.cacheRead ?? 0;
    }
  }

  finalize(now: number = Date.now()): TurnTelemetrySummary | null {
    if (this.runStartMs === null || this.turns === 0) {
      this.reset();
      return null;
    }

    const durationMs = Math.max(1, now - this.runStartMs);
    const effectiveGenMs = Math.max(1, this.generationMs || durationMs);

    let effectiveOutput = this.outputTokens;
    let estimatedTps = false;
    if (effectiveOutput <= 0 && this.streamedChars > 0) {
      effectiveOutput = Math.max(1, Math.round(this.streamedChars / 4));
      estimatedTps = true;
    }

    const tokensPerSec =
      effectiveOutput > 0 ? effectiveOutput / (effectiveGenMs / 1000) : undefined;

    const summary: TurnTelemetrySummary = {
      durationMs,
      generationMs: effectiveGenMs,
      ttftMs: this.firstTokenMs ?? undefined,
      tokensPerSec,
      estimatedTps,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      turns: this.turns,
    };

    this.reset();
    return summary;
  }

  reset(): void {
    this.runStartMs = null;
    this.turnStartMs = null;
    this.activeGenStartMs = null;
    this.firstTokenMs = null;
    this.generationMs = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheReadTokens = 0;
    this.streamedChars = 0;
    this.turns = 0;
  }
}
