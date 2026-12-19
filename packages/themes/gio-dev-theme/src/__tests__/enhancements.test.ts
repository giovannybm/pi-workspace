import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  formatCompactToolCallTitle,
  formatCompactToolSummary,
} from "../compact-tools.ts";
import { renderGioFooterLines } from "../footer.ts";
import { parseGitPorcelainV2 } from "../git-status.ts";
import { TurnTelemetryTracker, formatTurnTelemetry } from "../telemetry.ts";
import { formatThinkingPeek } from "../thinking-peek.ts";

describe("@pi-workspace/pi-theme-gio-dev enhancements", () => {
  it("parses git porcelain v2 status counters and renders them in the footer", () => {
    const sample = [
      "# branch.oid 1a2b3c4d5e6f7890",
      "# branch.head feat/acp-bridge",
      "# branch.upstream origin/feat/acp-bridge",
      "# branch.ab +2 -1",
      "1 M. N... 100644 100644 100644 aaa bbb src/a.ts",
      "1 MM N... 100644 100644 100644 aaa bbb src/b.ts",
      "1 .M N... 100644 100644 100644 aaa bbb src/c.ts",
      "1 .M N... 100644 100644 100644 aaa bbb src/d.ts",
      "? untracked.txt",
    ].join("\n");

    const parsed = parseGitPorcelainV2(sample);
    assert.equal(parsed.branch, "feat/acp-bridge");
    assert.equal(parsed.ahead, 2);
    assert.equal(parsed.behind, 1);
    assert.equal(parsed.staged, 2);
    assert.equal(parsed.modified, 3);
    assert.equal(parsed.untracked, 1);
    assert.equal(parsed.conflicted, 0);

    const footerLines = renderGioFooterLines(
      130,
      {
        cwd: "/workspace/pi-workspace",
        gitStatus: parsed,
        provider: "antigravity",
        modelId: "gemini-4-neon",
        thinkingLevel: "high",
        contextPercent: 25,
        contextWindow: 1_000_000,
        extensionStatuses: [],
        colorMode: "truecolor",
      },
      (_c, t) => t,
    );
    const plain = stripTerminalSequences(footerLines[0]!);
    assert.ok(plain.includes("feat/acp-bridge"));
    assert.ok(plain.includes("[+2 !3 ?1 ↑2 ↓1]"));
  });

  it("formats live 1-line and 2-line thinking peek previews", () => {
    const buf = "First thought line\n\nSecond reasoning line\nThird active line";
    const twoLines = formatThinkingPeek(buf, 2, "thinking", 0);
    assert.ok(twoLines?.includes("✦ think ⠋ Second reasoning line"));
    assert.ok(twoLines?.includes("Third active line"));

    const oneLine = formatThinkingPeek(buf, 1, "thinking", 1);
    assert.equal(oneLine, "✦ think ⠙ Third active line");

    const done = formatThinkingPeek(buf, 2, "done");
    assert.equal(done, "✦ thought ✓ Third active line");
  });

  it("tracks turn telemetry (TTFT, active tok/s excluding tool pauses, duration)", () => {
    const tracker = new TurnTelemetryTracker();
    tracker.onAgentStart(1000);
    tracker.onTurnStart(1000);
    tracker.onAssistantEvent(
      { type: "thinking_delta", contentIndex: 0, delta: "plan", partial: {} as never },
      1800, // TTFT = 800ms
    );
    tracker.onAssistantEvent(
      { type: "text_delta", contentIndex: 1, delta: "hello world", partial: {} as never },
      2500,
    );
    tracker.onAssistantMessageEnd(
      {
        role: "assistant",
        content: [],
        api: "antigravity-acp",
        provider: "antigravity",
        model: "gemini-4-neon",
        stopReason: "stop",
        timestamp: 1000,
        usage: {
          input: 1500,
          output: 100,
          cacheRead: 500,
          cacheWrite: 0,
          totalTokens: 2100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      3000, // 2.0s generation -> 50.0 tok/s
    );
    // Simulate 3s tool execution before settle at 6000ms.
    const summary = tracker.finalize(6000);
    assert.ok(summary);
    assert.equal(summary.ttftMs, 800);
    assert.equal(summary.durationMs, 5000);
    assert.equal(summary.generationMs, 2000);
    assert.equal(Math.round(summary.tokensPerSec ?? 0), 50);

    const formatted = formatTurnTelemetry(summary);
    assert.ok(formatted.includes("⚡ 50.0 tok/s"));
    assert.ok(formatted.includes("TTFT 800ms"));
    assert.ok(formatted.includes("5.0s"));
    assert.ok(formatted.includes("↑1.5k ↓100"));
    assert.ok(formatted.includes("cache 25%"));
  });

  it("formats compact 1-line tool titles and summaries for read, edit, and bash", () => {
    const readTitle = formatCompactToolCallTitle(
      "read",
      { path: "/repo/src/index.ts", offset: 10, limit: 25 },
      "/repo",
    );
    assert.deepEqual(readTitle, { label: "Read", target: "src/index.ts:10-34" });

    const editSummary = formatCompactToolSummary(
      "edit",
      { details: { diff: "--- a\n+++ b\n+added1\n+added2\n-removed1\n context" } },
      false,
      45,
    );
    assert.equal(editSummary, "+2 -1 · 45ms");

    const bashSummary = formatCompactToolSummary(
      "bash",
      { content: [{ type: "text", text: "line 1\nline 2\nline 3" }] },
      false,
      1250,
    );
    assert.equal(bashSummary, "ok · 3 lines · 1.3s");
  });
});
