import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clampAgyThoughtLevel,
  parseAgyAgentsOutput,
  parseAgyModelsOutput,
} from "../models.js";

describe("@pi-workspace/acp-client models", () => {
  it("parses `agy models` output, collapses effort tiers, and strips spinner/ANSI noise", () => {
    const sample = [
      "\r\u001b[36m⠋ Fetching available models...\r\u001b[0mgemini-4-neon-high             Gemini 4 Neon (High)",
      "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
      "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
      "gemini-4-neon-low              Gemini 4 Neon (Low)",
      "gemini-4-carbon-medium         Gemini 4 Carbon (Medium)",
      "gemini-4-carbon-high           Gemini 4 Carbon (High)",
      "gemini-4-carbon-low            Gemini 4 Carbon (Low)",
      "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
      "claude-opus-5-5-low            Claude Opus 5.5 (Low)",
      "claude-opus-5-5-high           Claude Opus 5.5 (High)",
      "gpt-oss-120b                   Retired Model",
      "Available models:",
    ].join("\n");

    const parsed = parseAgyModelsOutput(sample);
    assert.deepEqual(
      parsed.map((m) => ({ id: m.id, name: m.name, efforts: m.efforts })),
      [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          efforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "gemini-4-carbon",
          name: "Gemini 4 Carbon",
          efforts: ["low", "medium", "high"],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
          efforts: [],
        },
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          efforts: ["low", "high"],
        },
      ],
    );
  });

  it("clamps requested thinking levels to nearest supported effort", () => {
    assert.equal(clampAgyThoughtLevel("xhigh", ["low", "medium", "high"]), "high");
    assert.equal(clampAgyThoughtLevel("medium", ["low", "high"]), "high");
    assert.equal(clampAgyThoughtLevel("minimal", ["low", "medium", "high"]), "low");
    assert.equal(clampAgyThoughtLevel(undefined, ["low", "medium", "high", "xhigh"]), "high");
    assert.equal(clampAgyThoughtLevel("high", []), undefined);
  });

  it("parses `agy agents` output cleanly", () => {
    const parsed = parseAgyAgentsOutput(
      "architect   System design specialist\nreviewer - Code review agent\nNo agents found\n",
    );
    assert.deepEqual(parsed, [
      { name: "architect", description: "System design specialist" },
      { name: "reviewer", description: "Code review agent" },
    ]);
  });
});
