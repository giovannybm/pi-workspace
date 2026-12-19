import { spawn } from "node:child_process";

export type AgyThoughtLevel = "low" | "medium" | "high" | "xhigh";

export const AGY_THOUGHT_LEVEL_ORDER: readonly AgyThoughtLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

const EFFORT_RANK: Record<AgyThoughtLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
};

const DISCOVERY_TIMEOUT_MS = 8_000;
const MODELS_OUTPUT_CAP_BYTES = 1024 * 1024;

// ANSI escape sequences & spinner carriage-return prefixes printed by `agy models`.
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._]*-[A-Za-z0-9._-]*$/;
const TIER_SUFFIX_RE = /^(.+)-(xhigh|high|medium|low)$/;
const LABEL_TIER_RE = /\s*\((?:XHigh|High|Medium|Low|Extra)\)\s*$/i;
const EFFORT_CAPABLE_FAMILIES: readonly RegExp[] = [/^gemini-/, /^claude-/];
const HIDDEN_FAMILY_RE = /^gpt-oss-/;

export interface DiscoveredAgyModel {
  /** Base model ID accepted by `agy acp` `session/set_config_option("model", id)`. */
  id: string;
  /** Human-readable display name shown in Pi's `/model` picker. */
  name: string;
  /** Supported `thought_level` tiers for this base model; empty for fixed models. */
  efforts: AgyThoughtLevel[];
  /** Whether the model supports reasoning/thinking blocks. */
  reasoning: boolean;
  /** Context window size in tokens. */
  contextWindow: number;
  /** Maximum output tokens per turn. */
  maxTokens: number;
}

export interface DiscoverAgyModelsOptions {
  /** Binary name or path for Antigravity CLI. Defaults to `"agy"`. */
  command?: string;
  /** Maximum time to wait for `agy models` before falling back. Defaults to 8000ms. */
  timeoutMs?: number;
  /** Optional abort signal for cancelling model discovery. */
  signal?: AbortSignal;
}

export interface DiscoverAgyModelsResult {
  models: DiscoveredAgyModel[];
  source: "cli" | "fallback";
}

export const DEFAULT_ANTIGRAVITY_MODELS: readonly DiscoveredAgyModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    efforts: ["low", "medium", "high", "xhigh"],
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    efforts: ["low", "medium", "high"],
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    efforts: ["low", "medium", "high", "xhigh"],
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    efforts: ["low", "medium", "high"],
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_768,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    efforts: ["low", "medium", "high"],
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 32_768,
  },
];

function inferModelLimits(modelId: string): { contextWindow: number; maxTokens: number } {
  if (modelId.startsWith("claude-")) {
    return { contextWindow: 200_000, maxTokens: 32_768 };
  }
  return { contextWindow: 1_000_000, maxTokens: 65_536 };
}

/**
 * Maps a requested thinking level (e.g. from Pi's `SimpleStreamOptions.reasoning`)
 * onto the nearest supported `thought_level` for the model.
 */
export function clampAgyThoughtLevel(
  requested: string | undefined,
  supported: readonly AgyThoughtLevel[],
): AgyThoughtLevel | undefined {
  if (supported.length === 0) return undefined;

  let candidate: AgyThoughtLevel;
  switch (requested) {
    case "minimal":
    case "low":
      candidate = "low";
      break;
    case "medium":
      candidate = "medium";
      break;
    case "xhigh":
      candidate = "xhigh";
      break;
    case "high":
    case "max":
      candidate = "high";
      break;
    default:
      // Default to high if available, otherwise the highest available tier.
      return supported.includes("high") ? "high" : supported[supported.length - 1];
  }

  if (supported.includes(candidate)) {
    return candidate;
  }

  const idx = AGY_THOUGHT_LEVEL_ORDER.indexOf(candidate);
  for (let i = idx; i < AGY_THOUGHT_LEVEL_ORDER.length; i++) {
    const level = AGY_THOUGHT_LEVEL_ORDER[i];
    if (level && supported.includes(level)) return level;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const level = AGY_THOUGHT_LEVEL_ORDER[i];
    if (level && supported.includes(level)) return level;
  }
  return supported[0];
}

/**
 * Parses `agy models` stdout into deduplicated base models matching `agy acp`
 * `configOptions[id="model"]` values, with exact supported `thought_level` tiers.
 */
export function parseAgyModelsOutput(raw: string): DiscoveredAgyModel[] {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "");
  const entries = new Map<
    string,
    { id: string; name: string; efforts: Set<AgyThoughtLevel> }
  >();

  for (const rawLine of cleaned.split("\n")) {
    // `agy models` prints a `\r`-updated spinner on the first line before the first slug.
    const segment = rawLine.includes("\r")
      ? rawLine.slice(rawLine.lastIndexOf("\r") + 1)
      : rawLine;
    const line = segment.trim();
    if (!line) continue;

    const match = /^(\S+)(?:\s+(.+))?$/.exec(line);
    if (!match) continue;
    const slug = match[1]!;
    const rawLabel = (match[2] ?? slug).trim();

    if (!MODEL_SLUG_RE.test(slug)) continue;
    if (HIDDEN_FAMILY_RE.test(slug)) continue;

    const tierMatch = TIER_SUFFIX_RE.exec(slug);
    const isEffortFamily = EFFORT_CAPABLE_FAMILIES.some((re) => re.test(slug));

    let baseId = slug;
    let tier: AgyThoughtLevel | null = null;
    let displayName = rawLabel;

    if (tierMatch && isEffortFamily) {
      baseId = tierMatch[1]!;
      tier = tierMatch[2] as AgyThoughtLevel;
      displayName = rawLabel.replace(LABEL_TIER_RE, "").trim() || baseId;
    }

    let bucket = entries.get(baseId);
    if (!bucket) {
      bucket = {
        id: baseId,
        name: displayName,
        efforts: new Set(),
      };
      entries.set(baseId, bucket);
    }
    if (tier) {
      bucket.efforts.add(tier);
    }
  }

  return Array.from(entries.values()).map((bucket) => {
    const efforts = Array.from(bucket.efforts).sort(
      (a, b) => EFFORT_RANK[a] - EFFORT_RANK[b],
    );
    const limits = inferModelLimits(bucket.id);
    return {
      id: bucket.id,
      name: bucket.name,
      efforts,
      reasoning: efforts.length > 0 || bucket.id.includes("orchestrator"),
      contextWindow: limits.contextWindow,
      maxTokens: limits.maxTokens,
    };
  });
}

async function runAgyCliSubcommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return "";
  }

  return await new Promise<string>((resolve) => {
    let done = false;
    let output = "";
    let child: ReturnType<typeof spawn> | undefined;

    const finish = (value: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const killChild = () => {
      if (child && child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    };

    const onAbort = () => {
      killChild();
      finish("");
    };

    const timer = setTimeout(() => {
      killChild();
      finish("");
    }, timeoutMs);
    timer.unref();

    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      finish("");
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (done) return;
      if (output.length + chunk.length > MODELS_OUTPUT_CAP_BYTES) {
        killChild();
        finish("");
        return;
      }
      output += chunk;
    });

    child.once("error", () => finish(""));
    child.once("close", (code) => {
      finish(code === 0 ? output : "");
    });
  });
}

/**
 * Discovers available Antigravity models via `agy models`, falling back to a built-in
 * default catalog when the CLI is unavailable or offline.
 */
export async function discoverAgyModels(
  options: DiscoverAgyModelsOptions = {},
): Promise<DiscoverAgyModelsResult> {
  const command = options.command ?? "agy";
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const raw = await runAgyCliSubcommand(command, ["models"], timeoutMs, options.signal);
  const parsed = raw ? parseAgyModelsOutput(raw) : [];

  if (parsed.length > 0) {
    return { models: parsed, source: "cli" };
  }
  return {
    models: DEFAULT_ANTIGRAVITY_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] })),
    source: "fallback",
  };
}

export interface DiscoveredAgyAgent {
  name: string;
  description?: string;
}

/**
 * Parses `agy agents` output into a clean list of custom Antigravity agent names.
 */
export function parseAgyAgentsOutput(raw: string): DiscoveredAgyAgent[] {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "");
  const out: DiscoveredAgyAgent[] = [];
  const seen = new Set<string>();

  for (const rawLine of cleaned.split("\n")) {
    const segment = rawLine.includes("\r")
      ? rawLine.slice(rawLine.lastIndexOf("\r") + 1)
      : rawLine;
    const line = segment.trim();
    if (!line || line.startsWith("#") || /^no\s+agents/i.test(line)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+(?:[-–—:]\s*)?(.+))?$/.exec(line);
    if (!match) continue;
    const name = match[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, description: match[2]?.trim() || undefined });
  }
  return out;
}

/**
 * Discovers locally configured Antigravity custom agents via `agy agents`.
 */
export async function discoverAgyAgents(
  options: DiscoverAgyModelsOptions = {},
): Promise<DiscoveredAgyAgent[]> {
  const command = options.command ?? "agy";
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const raw = await runAgyCliSubcommand(command, ["agents"], timeoutMs, options.signal);
  return raw ? parseAgyAgentsOutput(raw) : [];
}
