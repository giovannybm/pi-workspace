import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Markdown,
  stripTerminalSequences,
  visibleWidth,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { boxAssistantMarkdown, splitMarkdownSegments } from "../output-box.ts";

const plainMdTheme: MarkdownTheme = {
  heading: (t) => t,
  link: (t) => t,
  linkUrl: (t) => t,
  code: (t) => t,
  codeBlock: (t) => t,
  codeBlockBorder: (t) => t,
  quote: (t) => t,
  quoteBorder: (t) => t,
  hr: (t) => t,
  listBullet: (t) => t,
  bold: (t) => t,
  italic: (t) => t,
  strikethrough: (t) => t,
  underline: (t) => t,
};

describe("@pi-workspace/pi-theme-gio-dev output-box", () => {
  it("splits mixed markdown into alternating text and code segments", () => {
    const sample = [
      "Hola mundo",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "Explicación final.",
    ].join("\n");

    const segments = splitMarkdownSegments(sample);
    assert.deepEqual(segments, [
      { kind: "text", content: "Hola mundo" },
      { kind: "code", lang: "ts", content: "const x = 1;" },
      { kind: "text", content: "Explicación final." },
    ]);
  });

  it("renders separated code header (lang left, [Copy] top-right) and borderless #9c7ca5 cards", () => {
    const sample = [
      "Resumen con **negrita**.",
      "",
      "```ts",
      "const s = `*no-italic*`; // <!-- keep comment -->",
      "```",
    ].join("\n");

    const copiedPayloads: string[] = [];
    const width = 64;
    const outer = new Markdown(sample, 1, 0, plainMdTheme, undefined, {
      transform: (md, availableWidth) =>
        boxAssistantMarkdown(md, availableWidth, {
          colorMode: "truecolor",
          markdownTheme: plainMdTheme,
          isStreaming: false,
          createCopyMarker: (text) => {
            copiedPayloads.push(text);
            return "";
          },
        }),
    });

    const rendered = outer.render(width);
    const plain = rendered.map((l) => stripTerminalSequences(l));
    const joinedPlain = plain.join("\n");

    for (const line of rendered) {
      assert.ok(
        visibleWidth(line) <= width,
        `Expected width <= ${width}, got ${visibleWidth(line)}`,
      );
    }

    // Zero box/pipeline characters anywhere so mouse copy stays clean.
    assert.equal(/[│╭╮╰╯─]/.test(joinedPlain), false);

    // Distinct backgrounds: text (#493250), separated code header (#5c3f64), code body (#3a2740).
    assert.ok(rendered.some((l) => l.includes("\x1b[48;2;73;50;80m")));
    assert.ok(rendered.some((l) => l.includes("\x1b[48;2;92;63;100m")));
    assert.ok(rendered.some((l) => l.includes("\x1b[48;2;58;39;64m")));

    // Code header separates language on the left and [Copy] on the top-right.
    const codeHeaderRow = plain.find((l) => l.includes("ts") && l.includes("[Copy]"));
    assert.ok(codeHeaderRow, "Expected code header row with lang and [Copy]");
    assert.ok(codeHeaderRow.indexOf("ts") < codeHeaderRow.indexOf("[Copy]"));

    // Both text and code registered copy payloads cleanly.
    assert.equal(copiedPayloads.length, 2);
    assert.ok(copiedPayloads[1]?.includes("const s = `*no-italic*`;"));
    assert.ok(plain.some((l) => l.includes("keep comment")));
  });

  it("hides [Copy] button while streaming unfinished code blocks", () => {
    const streaming = "```python\ndef hello():\n    return 42";
    const transformed = boxAssistantMarkdown(streaming, 48, {
      colorMode: "truecolor",
      markdownTheme: plainMdTheme,
      isStreaming: true,
      createCopyMarker: () => "",
    });
    const plain = stripTerminalSequences(transformed);
    assert.equal(/[│╭╮╰╯─]/.test(plain), false);
    assert.equal(plain.includes("[Copy]"), false);
    assert.ok(plain.includes("python"));
    assert.ok(plain.includes("def hello():"));
  });
});
