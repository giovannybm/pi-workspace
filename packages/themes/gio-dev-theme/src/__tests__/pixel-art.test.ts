import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  renderGioDevHeader,
  renderGioDevPixelArt,
  renderPiPixelLogo,
} from "../pixel-art.ts";

describe("@pi-workspace/pi-theme-gio-dev", () => {
  it("renders gio.dev pixel art with uniform 29-column width across 3 lines", () => {
    const art = renderGioDevPixelArt("truecolor");
    assert.equal(art.lines.length, 3);
    assert.equal(art.width, 29);
    for (const line of art.lines) {
      assert.equal(visibleWidth(line), 29);
    }
  });

  it("renders Pi half-block pixel logo and Apple Terminal fallback cleanly", () => {
    const blocks = renderPiPixelLogo("truecolor", true);
    assert.equal(blocks.width, 4);
    for (const line of blocks.lines) {
      assert.equal(visibleWidth(line), 4);
    }

    const fallback = renderPiPixelLogo("truecolor", false);
    assert.equal(fallback.width, 2);
    assert.equal(stripTerminalSequences(fallback.lines[0]), "Pi");
  });

  it("fits strictly within target terminal widths for wide, medium, and narrow screens", () => {
    for (const width of [24, 40, 56, 68, 84, 120]) {
      const lines = renderGioDevHeader(width, {
        version: "1.8.0",
        modelLabel: "antigravity/gemini-4-neon",
        cwdLabel: "~/projects-new/pi-workspace",
        hintsLine: "esc interrupt · ctrl+c clear · /model · /settings",
        colorMode: "truecolor",
        forceHalfBlocks: true,
      });

      assert.ok(lines.length >= 2);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `Line exceeded width ${width}: got ${visibleWidth(line)}`,
        );
      }
    }
  });

  it("places gio.dev on the left, pi info in the middle, and pi logo on the right in wide mode", () => {
    const lines = renderGioDevHeader(90, {
      version: "1.8.0",
      modelLabel: "antigravity/gemini-4-neon",
      cwdLabel: "~/projects-new/pi-workspace",
      hintsLine: "esc interrupt · ctrl+c clear",
      colorMode: "truecolor",
      forceHalfBlocks: true,
    });

    const row1 = stripTerminalSequences(lines[1]!);
    const row2 = stripTerminalSequences(lines[2]!);
    assert.ok(row1.startsWith("▄▀▀▀ █ ▄▀▀▄"));
    assert.ok(row1.includes("Pi v1.8.0 · antigravity/gemini-4-neon"));
    assert.ok(row1.trimEnd().endsWith("▀▀█"));
    assert.ok(row2.trimEnd().endsWith("█▀ █"));
  });
});
