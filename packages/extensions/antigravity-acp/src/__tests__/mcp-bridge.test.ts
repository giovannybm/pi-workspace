import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveMcpValue, resolvePiMcpServersForAcp } from "../mcp-bridge.ts";

describe("@pi-workspace/pi-antigravity-acp mcp-bridge", () => {
  it("resolves env interpolations cleanly", () => {
    process.env.TEST_PI_MCP_TOKEN = "secret-123";
    try {
      assert.equal(resolveMcpValue("Bearer ${TEST_PI_MCP_TOKEN}"), "Bearer secret-123");
      assert.equal(resolveMcpValue("$TEST_PI_MCP_TOKEN"), "secret-123");
      assert.equal(resolveMcpValue("${UNSET_PI_MCP_VAR}"), "${UNSET_PI_MCP_VAR}");
    } finally {
      delete process.env.TEST_PI_MCP_TOKEN;
    }
  });

  it("merges user and trusted project mcp.json with override-only disable rules", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-test-"));
    const agentDir = path.join(tmpRoot, "agent");
    const projectDir = path.join(tmpRoot, "project");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });

    fs.writeFileSync(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          stitch: {
            url: "https://stitch.googleapis.com/mcp",
            headers: { "X-Goog-Api-Key": "demo-key" },
          },
          localfs: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
            env: { NODE_ENV: "production" },
          },
          legacy: {
            type: "sse",
            url: "https://example.com/sse",
          },
        },
      }),
    );

    fs.writeFileSync(
      path.join(projectDir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          localfs: { enabled: false },
          docs: { url: "https://docs.example.com/mcp" },
        },
      }),
    );

    try {
      // Untrusted project: ignores .pi/mcp.json
      const untrusted = resolvePiMcpServersForAcp({
        cwd: projectDir,
        agentDir,
        isProjectTrusted: false,
      });
      assert.deepEqual(
        untrusted.summaries.map((s) => s.name).sort(),
        ["localfs", "stitch"],
      );
      assert.equal(untrusted.skipped.length, 1);
      assert.equal(untrusted.skipped[0]?.name, "legacy");

      // Trusted project: disables localfs via override-only entry and adds docs
      const trusted = resolvePiMcpServersForAcp({
        cwd: projectDir,
        agentDir,
        isProjectTrusted: true,
      });
      assert.deepEqual(
        trusted.summaries.map((s) => s.name).sort(),
        ["docs", "stitch"],
      );
      const stitch = trusted.servers.find((s) => s.name === "stitch");
      assert.deepEqual(stitch, {
        name: "stitch",
        type: "http",
        url: "https://stitch.googleapis.com/mcp",
        headers: [{ name: "X-Goog-Api-Key", value: "demo-key" }],
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
