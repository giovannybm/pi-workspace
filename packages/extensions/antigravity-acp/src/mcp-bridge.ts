import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { McpServer } from "@pi-workspace/acp-client";

export interface InheritedMcpSummary {
  name: string;
  transport: "http" | "stdio";
  target: string;
  source: "user" | "project" | "extension";
  headerCount?: number;
  envCount?: number;
}

export interface ResolvePiMcpResult {
  servers: McpServer[];
  summaries: InheritedMcpSummary[];
  skipped: Array<{ name: string; reason: string }>;
}

interface RawMcpEntry {
  type?: string;
  url?: string;
  headers?: Record<string, unknown>;
  command?: string;
  args?: unknown[];
  env?: Record<string, unknown>;
  enabled?: boolean;
  oauth?: unknown;
  auth?: unknown;
}

function resolveAgentDir(): string {
  return (
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.join(os.homedir(), ".pi", "agent")
  );
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * Expands Pi's `mcp.json` value interpolations: `${VAR}`, `$VAR`, and leading `!command`.
 */
export function resolveMcpValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("!")) {
    const cmd = trimmed.slice(1).trim();
    if (!cmd) return "";
    try {
      return execFileSync("sh", ["-c", cmd], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  }

  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
    const name = (braced ?? bare) as string;
    const envVal = process.env[name];
    return envVal !== undefined ? envVal : match;
  });
}

function readMcpJsonFile(filePath: string): Record<string, RawMcpEntry> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const servers = (parsed as { mcpServers?: unknown }).mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return {};
    return servers as Record<string, RawMcpEntry>;
  } catch {
    return {};
  }
}

function isOverrideOnlyEntry(entry: RawMcpEntry): boolean {
  return (
    entry.command === undefined &&
    entry.url === undefined &&
    entry.type === undefined
  );
}

/**
 * Merges extension-registered MCPs, user `~/.pi/agent/mcp.json`, and trusted project
 * `.pi/mcp.json` using Pi's exact precedence rules, converting them into ACP `McpServer[]`
 * entries ready for `session/new`, `session/load`, and `session/resume`.
 *
 * NOTE: Deliberately does NOT subscribe to `mcp_servers_change` so Pi's built-in MCP
 * extension remains the owner of Pi's MCP lifecycle.
 */
export function resolvePiMcpServersForAcp(options: {
  pi?: ExtensionAPI;
  cwd: string;
  isProjectTrusted: boolean;
  agentDir?: string;
}): ResolvePiMcpResult {
  const agentDir = options.agentDir ?? resolveAgentDir();
  const merged = new Map<string, { entry: RawMcpEntry; source: "user" | "project" | "extension" }>();

  // 1. Extension-registered servers (lowest precedence)
  if (options.pi && typeof options.pi.getMcpServers === "function") {
    try {
      for (const reg of options.pi.getMcpServers()) {
        merged.set(reg.name, {
          entry: reg.config as unknown as RawMcpEntry,
          source: "extension",
        });
      }
    } catch {
      // Ignore if called before MCP registry is ready.
    }
  }

  // 2. User-level ~/.pi/agent/mcp.json
  const userEntries = readMcpJsonFile(path.join(agentDir, "mcp.json"));
  for (const [name, entry] of Object.entries(userEntries)) {
    if (entry && typeof entry === "object") {
      merged.set(name, { entry, source: "user" });
    }
  }

  // 3. Trusted project-level .pi/mcp.json (supports override-only { enabled: false })
  if (options.isProjectTrusted) {
    const projectEntries = readMcpJsonFile(path.join(options.cwd, ".pi", "mcp.json"));
    for (const [name, entry] of Object.entries(projectEntries)) {
      if (!entry || typeof entry !== "object") continue;
      const existing = merged.get(name);
      if (existing && isOverrideOnlyEntry(entry)) {
        merged.set(name, {
          entry: { ...existing.entry, ...entry },
          source: existing.source,
        });
      } else {
        merged.set(name, { entry, source: "project" });
      }
    }
  }

  const servers: McpServer[] = [];
  const summaries: InheritedMcpSummary[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];

  for (const [name, { entry, source }] of merged.entries()) {
    if (entry.enabled === false) {
      skipped.push({ name, reason: "disabled in mcp.json" });
      continue;
    }
    if (entry.type === "sse") {
      skipped.push({ name, reason: "legacy SSE transport is not supported by Pi" });
      continue;
    }

    if (typeof entry.url === "string" && entry.url.trim()) {
      const headers: Array<{ name: string; value: string }> = [];
      if (entry.headers && typeof entry.headers === "object") {
        for (const [hName, hVal] of Object.entries(entry.headers)) {
          if (typeof hVal === "string") {
            headers.push({ name: hName, value: resolveMcpValue(hVal) });
          }
        }
      }
      const url = entry.url.trim();
      servers.push({
        name,
        type: "http",
        url,
        headers,
      });
      summaries.push({
        name,
        transport: "http",
        target: url,
        source,
        headerCount: headers.length,
      });
      continue;
    }

    if (typeof entry.command === "string" && entry.command.trim()) {
      const command = expandHome(entry.command.trim());
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === "string").map(expandHome)
        : [];
      const env: Array<{ name: string; value: string }> = [];
      if (entry.env && typeof entry.env === "object") {
        for (const [eName, eVal] of Object.entries(entry.env)) {
          if (typeof eVal === "string") {
            env.push({ name: eName, value: resolveMcpValue(eVal) });
          }
        }
      }
      servers.push({
        name,
        command,
        args,
        env,
      });
      summaries.push({
        name,
        transport: "stdio",
        target: [command, ...args].join(" "),
        source,
        envCount: env.length,
      });
      continue;
    }

    skipped.push({ name, reason: "missing url or command" });
  }

  return { servers, summaries, skipped };
}
