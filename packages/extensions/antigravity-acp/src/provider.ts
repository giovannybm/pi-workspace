import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ThinkingLevelMap,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  clampAgyThoughtLevel,
  discoverAgyModels,
  type AcpTurnUsage,
  type AgyThoughtLevel,
  type ContentBlock,
  type DiscoveredAgyModel,
} from "@pi-workspace/acp-client";
import type { AntigravityBridgeManager } from "./bridge-manager.js";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_API_ID = "antigravity-acp";
const MAX_HANDOFF_CHARS = 24_000;

export interface ExtractedProviderInput {
  prompt: string;
  extraBlocks: ContentBlock[];
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

function toPiUsage(acpUsage?: AcpTurnUsage | null): Usage {
  const usage = zeroUsage();
  if (!acpUsage) return usage;
  usage.input = acpUsage.inputTokens ?? 0;
  usage.output = acpUsage.outputTokens ?? 0;
  usage.cacheRead = acpUsage.cachedReadTokens ?? 0;
  usage.cacheWrite = acpUsage.cachedWriteTokens ?? 0;
  if (acpUsage.thoughtTokens !== undefined) {
    usage.reasoning = acpUsage.thoughtTokens;
  }
  usage.totalTokens =
    acpUsage.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return usage;
}

/**
 * Builds Pi's `thinkingLevelMap` so the thinking picker only offers tiers supported by this model.
 */
export function buildThinkingLevelMap(
  efforts: readonly AgyThoughtLevel[],
): ThinkingLevelMap | undefined {
  if (efforts.length === 0) return undefined;
  return {
    off: null,
    minimal: null,
    low: efforts.includes("low") ? "low" : null,
    medium: efforts.includes("medium") ? "medium" : null,
    high: efforts.includes("high") ? "high" : null,
    xhigh: efforts.includes("xhigh") ? "xhigh" : null,
    max: null,
  };
}

/**
 * Converts a discovered Antigravity model into Pi's `ProviderChatModelConfig`.
 */
export function toPiModelConfig(entry: DiscoveredAgyModel): ProviderModelConfig {
  return {
    type: "chat",
    id: entry.id,
    name: entry.name,
    reasoning: entry.reasoning,
    ...(entry.efforts.length > 0
      ? { thinkingLevelMap: buildThinkingLevelMap(entry.efforts) }
      : {}),
    input: ["text", "image"],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
  };
}

function extractTextFromMessageContent(
  content: string | Array<{ type: string; text?: string }>,
): string {
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text!)
    .join("\n");
}

/**
 * Extracts the latest user prompt (plus any attached images) from Pi's normalized
 * `TranscriptContext`. When handing off mid-session into a fresh Antigravity ACP
 * conversation (EstebanForge issue #25), includes a bounded digest of prior turns.
 */
export function buildAcpInputFromTranscript(
  context: TranscriptContext,
  options: { isFirstAcpTurn: boolean },
): ExtractedProviderInput {
  const messages = context.messages;

  // Find the trailing contiguous run of user messages so consecutive prompts / images aren't dropped.
  let runEnd = messages.length - 1;
  while (runEnd >= 0 && messages[runEnd]?.role !== "user") {
    runEnd -= 1;
  }

  let runStart = runEnd;
  while (runStart > 0 && messages[runStart - 1]?.role === "user") {
    runStart -= 1;
  }

  const promptParts: string[] = [];
  const extraBlocks: ContentBlock[] = [];

  if (runEnd >= 0) {
    for (let i = runStart; i <= runEnd; i += 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "user") continue;
      if (typeof msg.content === "string") {
        if (msg.content.trim()) promptParts.push(msg.content);
      } else {
        for (const block of msg.content) {
          if (block.type === "text" && block.text.trim()) {
            promptParts.push(block.text);
          } else if (block.type === "image") {
            extraBlocks.push({
              type: "image",
              data: block.data,
              mimeType: block.mimeType,
            });
          }
        }
      }
    }
  }

  const latestPrompt = promptParts.join("\n\n").trim() || "Continue.";

  if (!options.isFirstAcpTurn) {
    return { prompt: latestPrompt, extraBlocks };
  }

  // On a brand-new ACP session, carry prior conversation history if switching into Antigravity mid-session.
  const priorMessages = runStart > 0 ? messages.slice(0, runStart) : [];
  const digestLines: string[] = [];

  for (const msg of priorMessages) {
    if (msg.role === "user") {
      const txt = extractTextFromMessageContent(msg.content).trim();
      if (txt) digestLines.push(`User: ${txt}`);
    } else if (msg.role === "assistant") {
      const txt = extractTextFromMessageContent(msg.content).trim();
      if (txt) digestLines.push(`Assistant: ${txt}`);
    } else if (msg.role === "toolResult") {
      const txt = extractTextFromMessageContent(msg.content).trim();
      if (txt) digestLines.push(`Tool(${msg.toolName}): ${txt.slice(0, 600)}`);
    }
  }

  const systemPrompt = getCurrentSystemPrompt(messages);
  const sections: string[] = [];

  // Put the user's current request FIRST so large handoffs never obscure it (EstebanForge issue #44).
  sections.push(latestPrompt);

  if (digestLines.length > 0) {
    let digest = digestLines.join("\n\n");
    if (digest.length > MAX_HANDOFF_CHARS) {
      digest = `...(earlier history truncated)...\n\n${digest.slice(-MAX_HANDOFF_CHARS)}`;
    }
    sections.push(
      `<prior_pi_conversation_context>\n${digest}\n</prior_pi_conversation_context>`,
    );
  }

  if (systemPrompt && process.env.AGY_INCLUDE_PI_SYSTEM_PROMPT === "1") {
    sections.push(`<pi_system_prompt>\n${systemPrompt.slice(0, 8000)}\n</pi_system_prompt>`);
  }

  return {
    prompt: sections.join("\n\n"),
    extraBlocks,
  };
}

function mapStopReason(stopReason: string): "stop" | "length" {
  return stopReason === "max_tokens" ? "length" : "stop";
}

/**
 * Registers Google Antigravity (`agy acp`) as a native Pi model provider (`antigravity/*`)
 * so users can list (`pi --list-models`) and select Antigravity models directly in `/model`.
 */
export async function registerAntigravityProvider(
  pi: ExtensionAPI,
  manager: AntigravityBridgeManager,
): Promise<{ models: ProviderModelConfig[]; source: "cli" | "fallback" }> {
  const effortMap = new Map<string, AgyThoughtLevel[]>();

  const loadCatalog = async (signal?: AbortSignal) => {
    const discovered = await discoverAgyModels({
      command: manager.getCommand(),
      signal,
    });
    effortMap.clear();
    for (const item of discovered.models) {
      effortMap.set(item.id, item.efforts);
    }
    return {
      models: discovered.models.map(toPiModelConfig),
      source: discovered.source,
    };
  };

  const initial = await loadCatalog();

  const streamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const supportedEfforts = effortMap.get(model.id) ?? [];
      const thoughtLevel = clampAgyThoughtLevel(options?.reasoning, supportedEfforts);

      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseModel: model.id,
        ...(thoughtLevel ? { providerThinkingLevel: thoughtLevel } : {}),
        ...(options?.reasoning ? { thinkingLevel: options.reasoning } : {}),
        usage: zeroUsage(),
        stopReason: "stop",
        timestamp: Date.now(),
      };

      let started = false;
      let activeBlockType: "text" | "thinking" | null = null;
      let activeBlockIndex = -1;

      const ensureStarted = () => {
        if (!started) {
          started = true;
          stream.push({ type: "start", partial: output });
        }
      };

      const closeActiveBlock = () => {
        if (activeBlockType === "text" && activeBlockIndex >= 0) {
          const block = output.content[activeBlockIndex] as TextContent | undefined;
          stream.push({
            type: "text_end",
            contentIndex: activeBlockIndex,
            content: block?.text ?? "",
            partial: output,
          });
        } else if (activeBlockType === "thinking" && activeBlockIndex >= 0) {
          const block = output.content[activeBlockIndex] as ThinkingContent | undefined;
          stream.push({
            type: "thinking_end",
            contentIndex: activeBlockIndex,
            content: block?.thinking ?? "",
            partial: output,
          });
        }
        activeBlockType = null;
        activeBlockIndex = -1;
      };

      const appendTextDelta = (delta: string) => {
        if (!delta) return;
        ensureStarted();
        if (activeBlockType !== "text") {
          closeActiveBlock();
          activeBlockIndex = output.content.length;
          output.content.push({ type: "text", text: "" });
          activeBlockType = "text";
          stream.push({
            type: "text_start",
            contentIndex: activeBlockIndex,
            partial: output,
          });
        }
        const block = output.content[activeBlockIndex] as TextContent;
        block.text += delta;
        stream.push({
          type: "text_delta",
          contentIndex: activeBlockIndex,
          delta,
          partial: output,
        });
      };

      const appendThinkingDelta = (delta: string) => {
        if (!delta) return;
        ensureStarted();
        if (activeBlockType !== "thinking") {
          closeActiveBlock();
          activeBlockIndex = output.content.length;
          output.content.push({ type: "thinking", thinking: "" });
          activeBlockType = "thinking";
          stream.push({
            type: "thinking_start",
            contentIndex: activeBlockIndex,
            partial: output,
          });
        }
        const block = output.content[activeBlockIndex] as ThinkingContent;
        block.thinking += delta;
        stream.push({
          type: "thinking_delta",
          contentIndex: activeBlockIndex,
          delta,
          partial: output,
        });
      };

      try {
        const isFirstAcpTurn = !manager.hasActiveSession && manager.completedProviderTurns === 0;
        let payload: {
          prompt: string;
          extraBlocks: ContentBlock[];
          model: string;
          thoughtLevel?: string;
        } = {
          ...buildAcpInputFromTranscript(context, { isFirstAcpTurn }),
          model: model.id,
          thoughtLevel,
        };

        if (options?.onPayload) {
          const replaced = await options.onPayload(payload, model);
          if (replaced && typeof replaced === "object") {
            payload = { ...payload, ...(replaced as Partial<typeof payload>) };
          }
        }

        ensureStarted();

        const result = await manager.runPrompt(undefined, {
          prompt: payload.prompt,
          extraBlocks: payload.extraBlocks,
          model: payload.model,
          thoughtLevel: payload.thoughtLevel,
          signal: options?.signal,
          onProgress: (event) => {
            void options?.onProviderStreamEvent?.(event.update, model);
            if (event.type === "text" && event.delta) {
              appendTextDelta(event.delta);
            } else if (event.type === "thought" && event.delta) {
              appendThinkingDelta(event.delta);
            }
          },
        });

        // Surface quota notices if the server reported one without assistant text.
        if (result.quotaNotice && !result.text.trim()) {
          appendTextDelta(`> Antigravity quota notice: ${result.quotaNotice}`);
        }

        closeActiveBlock();
        manager.markProviderTurnCompleted();

        output.usage = toPiUsage(result.usage);
        output.rawStopReason = result.stopReason;
        output.responseId = result.sessionId;

        if (result.stopReason === "cancelled" || options?.signal?.aborted) {
          output.stopReason = "aborted";
          output.errorMessage = "Request aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end();
          return;
        }

        const reason = mapStopReason(result.stopReason);
        output.stopReason = reason;
        output.endTurn = true;
        stream.push({ type: "done", reason, message: output });
        stream.end();
      } catch (error) {
        closeActiveBlock();
        const aborted = Boolean(options?.signal?.aborted);
        output.stopReason = aborted ? "aborted" : "error";
        output.errorMessage = aborted
          ? "Request aborted"
          : error instanceof Error
            ? error.message
            : String(error);
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: output,
        });
        stream.end();
      }
    })();

    return stream;
  };

  pi.registerProvider(ANTIGRAVITY_PROVIDER_ID, {
    name: "Antigravity (ACP)",
    api: ANTIGRAVITY_API_ID,
    baseUrl: "acp://agy",
    apiKey: "agy-cli-auth",
    models: initial.models,
    refreshModels: async (context) => {
      const refreshed = await loadCatalog(context.signal);
      return refreshed.models;
    },
    streamSimple,
  });

  return initial;
}
