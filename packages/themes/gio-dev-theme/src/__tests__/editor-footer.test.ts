import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { frameEditorLines } from "../editor.ts";
import { formatTokenCount, renderGioFooterLines } from "../footer.ts";

describe("@pi-workspace/pi-theme-gio-dev editor & footer", () => {
  it("frames prompt editor with outer margin and rounded corners", () => {
    const base = [
      "────────────────────────────────────────",
      " hola mundo                             ",
      "────────────────────────────────────────",
      " /model   Select model",
    ];
    const width = 50;
    const framed = frameEditorLines(base, width, (t) => t, 2);

    assert.equal(framed.length, 4);
    assert.ok(framed[0]!.startsWith("  ╭"));
    assert.ok(framed[0]!.endsWith("╮"));
    assert.ok(framed[1]!.startsWith("  │ "));
    assert.ok(framed[1]!.endsWith(" │"));
    assert.ok(framed[2]!.startsWith("  ╰"));
    assert.ok(framed[2]!.endsWith("╯"));
    // Autocomplete line below bottom border keeps the outer margin.
    assert.ok(framed[3]!.startsWith("  "));
    for (const line of framed) {
      assert.ok(visibleWidth(line) <= width);
    }
  });

  it("renders colorful footer within width bounds across narrow, medium, and wide terminals", () => {
    const snapshot = {
      cwd: "/workspace/pi-workspace",
      gitBranch: "main",
      provider: "antigravity",
      modelId: "gemini-4-neon",
      thinkingLevel: "high",
      contextPercent: 42.3,
      contextWindow: 1_000_000,
      inputTokens: 12_400,
      outputTokens: 3_200,
      extensionStatuses: [["antigravity-acp", "AGY · default · 215a02fc"]] as Array<[string, string]>,
      colorMode: "truecolor" as const,
    };

    for (const width of [36, 68, 100, 140]) {
      const lines = renderGioFooterLines(width, snapshot, (_c, t) => t);
      assert.equal(lines.length, 2);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `Footer exceeded width ${width}: ${visibleWidth(line)}`,
        );
      }
    }

    const wide = renderGioFooterLines(120, snapshot, (_c, t) => t);
    const row1Plain = stripTerminalSequences(wide[0]!);
    assert.ok(row1Plain.includes("main"));
    assert.ok(row1Plain.includes("antigravity/gemini-4-neon"));
    assert.ok(row1Plain.includes("✦ high"));
    assert.ok(row1Plain.includes("42%"));
    assert.ok(row1Plain.includes("↑12.4k ↓3.2k"));
    // Contains logo blue (#4f8eb3), coral (#e48a7a), yellow (#eab65d), and mauve (#9c7ca5).
    assert.ok(wide[0]!.includes("\x1b[38;2;79;142;179m"));
    assert.ok(wide[0]!.includes("\x1b[38;2;228;138;122m"));
    assert.ok(wide[0]!.includes("\x1b[38;2;234;182;93m"));
    assert.ok(wide[0]!.includes("\x1b[38;2;156;124;165m"));
  });

  it("formats token counts cleanly", () => {
    assert.equal(formatTokenCount(420), "420");
    assert.equal(formatTokenCount(12_400), "12.4k");
    assert.equal(formatTokenCount(1_500_000), "1.5M");
  });
});
