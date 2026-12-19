import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSafeBoolean, type PermissionPolicy } from "@pi-workspace/acp-client";

export interface GlobalBridgeConfig {
  permissionPolicy: PermissionPolicy;
  defaultMode: string;
  agent: string | null;
  inheritPiMcp: boolean;
  sandbox: boolean;
  disableTelemetry: boolean;
}

export const DEFAULT_BRIDGE_CONFIG: GlobalBridgeConfig = {
  // Matches Pi's native non-nagging workflow and EstebanForge/pi-antigravity-bridge defaults.
  permissionPolicy: "allow-always",
  defaultMode: "auto",
  agent: null,
  inheritPiMcp: true,
  sandbox: false,
  disableTelemetry: true,
};

export function parsePermissionPolicy(
  raw: unknown,
  fallback: PermissionPolicy,
): PermissionPolicy {
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "ask" ||
    normalized === "allow-once" ||
    normalized === "allow-always" ||
    normalized === "deny"
  ) {
    return normalized;
  }
  return fallback;
}

export function resolveBridgeConfigPath(): string {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "antigravity-acp.json");
}

/**
 * Loads global bridge preferences from `<agentDir>/antigravity-acp.json`, applying
 * safe boolean parsing (EstebanForge issue #23) and environment variable overrides.
 */
export function loadBridgeConfig(
  configPath: string = resolveBridgeConfigPath(),
): GlobalBridgeConfig {
  let fileData: Record<string, unknown> = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fileData = parsed as Record<string, unknown>;
      }
    }
  } catch {
    // Ignore malformed config file and fall back to safe defaults.
  }

  const filePermission = parsePermissionPolicy(
    fileData.permissionPolicy,
    DEFAULT_BRIDGE_CONFIG.permissionPolicy,
  );
  const fileMode =
    typeof fileData.defaultMode === "string" && fileData.defaultMode.trim()
      ? fileData.defaultMode.trim()
      : DEFAULT_BRIDGE_CONFIG.defaultMode;
  const fileAgent =
    typeof fileData.agent === "string" && fileData.agent.trim()
      ? fileData.agent.trim()
      : null;
  const fileInheritPiMcp = parseSafeBoolean(
    fileData.inheritPiMcp,
    DEFAULT_BRIDGE_CONFIG.inheritPiMcp,
  );
  const fileSandbox = parseSafeBoolean(fileData.sandbox, DEFAULT_BRIDGE_CONFIG.sandbox);
  const fileDisableTelemetry = parseSafeBoolean(
    fileData.disableTelemetry,
    DEFAULT_BRIDGE_CONFIG.disableTelemetry,
  );

  return {
    permissionPolicy: parsePermissionPolicy(
      process.env.AGY_PERMISSION_POLICY,
      filePermission,
    ),
    defaultMode: process.env.AGY_MODE?.trim() || fileMode,
    agent: process.env.AGY_AGENT?.trim() || fileAgent,
    inheritPiMcp:
      process.env.AGY_INHERIT_PI_MCP !== undefined
        ? parseSafeBoolean(process.env.AGY_INHERIT_PI_MCP, fileInheritPiMcp)
        : fileInheritPiMcp,
    sandbox:
      process.env.AGY_SANDBOX !== undefined
        ? parseSafeBoolean(process.env.AGY_SANDBOX, fileSandbox)
        : fileSandbox,
    disableTelemetry:
      process.env.AGY_DISABLE_TELEMETRY !== undefined
        ? parseSafeBoolean(process.env.AGY_DISABLE_TELEMETRY, fileDisableTelemetry)
        : fileDisableTelemetry,
  };
}

/**
 * Atomically persists global bridge preferences to `<agentDir>/antigravity-acp.json`.
 */
export function saveBridgeConfig(
  patch: Partial<GlobalBridgeConfig>,
  configPath: string = resolveBridgeConfigPath(),
): GlobalBridgeConfig {
  const current = loadBridgeConfig(configPath);
  const next: GlobalBridgeConfig = {
    ...current,
    ...patch,
  };

  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmpPath = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, configPath);
  } catch {
    // Do not crash Pi if the config directory is read-only.
  }

  return next;
}
