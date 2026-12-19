import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationContentValue,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
} from "@pi-workspace/acp-client";
import { withDialogLock } from "./dialog-lock.js";

function extractEnumOptions(
  schema: ElicitationPropertySchema,
): Array<{ value: string; label: string }> | null {
  const rec = schema as Record<string, unknown>;

  if (Array.isArray(rec.oneOf) && rec.oneOf.length > 0) {
    const opts = (rec.oneOf as EnumOption[])
      .filter((o) => o && typeof o.const === "string")
      .map((o) => ({
        value: o.const,
        label: o.description ? `${o.title || o.const} — ${o.description}` : o.title || o.const,
      }));
    if (opts.length > 0) return opts;
  }

  if (Array.isArray(rec.enum) && rec.enum.length > 0) {
    const names = Array.isArray(rec.enumNames) ? (rec.enumNames as string[]) : undefined;
    return (rec.enum as unknown[]).map((val, idx) => {
      const s = String(val);
      return { value: s, label: names?.[idx] || s };
    });
  }

  return null;
}

function extractMultiSelectOptions(
  schema: ElicitationPropertySchema,
): Array<{ value: string; label: string }> {
  const rec = schema as Record<string, unknown>;
  const items = rec.items as Record<string, unknown> | undefined;
  if (!items || typeof items !== "object") return [];

  if (Array.isArray(items.anyOf)) {
    return (items.anyOf as EnumOption[])
      .filter((o) => o && typeof o.const === "string")
      .map((o) => ({ value: o.const, label: o.title || o.const }));
  }
  if (Array.isArray(items.enum)) {
    return (items.enum as unknown[]).map((v) => ({ value: String(v), label: String(v) }));
  }
  return [];
}

async function promptMultiSelect(
  ctx: ExtensionContext,
  title: string,
  options: Array<{ value: string; label: string }>,
  initialSelected: string[],
  signal: AbortSignal,
): Promise<string[] | undefined> {
  const selected = new Set(initialSelected);

  while (!signal.aborted) {
    const doneLabel = `✓ Done (${selected.size} selected)`;
    const cancelLabel = "✕ Cancel";
    const rows = [
      ...options.map((opt) => `${selected.has(opt.value) ? "[x]" : "[ ]"} ${opt.label}`),
      doneLabel,
      cancelLabel,
    ];

    const picked = await ctx.ui.select(title, rows, {
      blockedKind: "question",
      signal,
    });

    if (!picked || picked === cancelLabel || signal.aborted) {
      return undefined;
    }
    if (picked === doneLabel) {
      return Array.from(selected);
    }

    const idx = rows.indexOf(picked);
    const opt = idx >= 0 && idx < options.length ? options[idx] : undefined;
    if (opt) {
      if (selected.has(opt.value)) selected.delete(opt.value);
      else selected.add(opt.value);
    }
  }

  return undefined;
}

/**
 * Presents an ACP `elicitation/create` request (form or URL mode) using Pi's native
 * TUI dialogs, serialized through the cross-extension FIFO dialog lock.
 */
export async function promptElicitationInPi(
  ctx: ExtensionContext | null,
  request: CreateElicitationRequest,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (!ctx || !ctx.hasUI) {
    return { action: "decline" };
  }

  return await withDialogLock(async (): Promise<CreateElicitationResponse> => {
    if (signal.aborted) {
      return { action: "cancel" };
    }

    // URL-based elicitation (e.g. OAuth sign-in or external confirmation)
    if (request.mode === "url" && "url" in request && typeof request.url === "string") {
      const ok = await ctx.ui.confirm(
        "Antigravity — Action Required",
        `${request.message}\n\nURL: ${request.url}\n\nOpen this URL in your browser, then confirm to continue.`,
        { blockedKind: "auth", signal },
      );
      if (signal.aborted || !ok) return { action: "cancel" };
      return { action: "accept" };
    }

    // Form-based elicitation (structured interactive questions)
    if (request.mode !== "form" || !("requestedSchema" in request) || !request.requestedSchema) {
      const ok = await ctx.ui.confirm("Antigravity Question", request.message, {
        blockedKind: "question",
        signal,
      });
      if (signal.aborted) return { action: "cancel" };
      return ok ? { action: "accept", content: {} } : { action: "decline" };
    }

    const schema = request.requestedSchema as ElicitationSchema;
    const properties = (schema.properties ?? {}) as Record<string, ElicitationPropertySchema>;
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(properties) as Array<[string, ElicitationPropertySchema]>;

    if (entries.length === 0) {
      const ok = await ctx.ui.confirm(
        schema.title || "Antigravity Question",
        request.message,
        { blockedKind: "question", signal },
      );
      if (signal.aborted) return { action: "cancel" };
      return ok ? { action: "accept", content: {} } : { action: "decline" };
    }

    const content: Record<string, ElicitationContentValue> = {};
    const total = entries.length;

    if (request.message.trim()) {
      ctx.ui.notify(`Antigravity pregunta: ${request.message.trim()}`, "info");
    }

    for (let i = 0; i < total; i += 1) {
      if (signal.aborted) return { action: "cancel" };

      const [key, propSchema] = entries[i]!;
      const rec = propSchema as Record<string, unknown>;
      const label = (typeof rec.title === "string" && rec.title.trim()) || key;
      const desc = typeof rec.description === "string" ? rec.description.trim() : "";
      const isRequired = requiredSet.has(key);
      const stepPrefix = total > 1 ? `[${i + 1}/${total}] ` : "";
      const header = `${stepPrefix}${label}${isRequired ? " *" : ""}${desc ? ` — ${desc}` : ""}`;

      if (propSchema.type === "boolean") {
        const answer = await ctx.ui.confirm(
          `${stepPrefix}${label}`,
          desc || request.message || `Enable ${label}?`,
          { blockedKind: "question", signal },
        );
        if (signal.aborted) return { action: "cancel" };
        content[key] = answer;
        continue;
      }

      if (propSchema.type === "array") {
        const opts = extractMultiSelectOptions(propSchema);
        const defaults = Array.isArray(rec.default) ? (rec.default as string[]) : [];
        if (opts.length > 0) {
          const picked = await promptMultiSelect(ctx, header, opts, defaults, signal);
          if (picked === undefined || signal.aborted) return { action: "cancel" };
          content[key] = picked;
        } else {
          const raw = await ctx.ui.input(
            header,
            defaults.join(", ") || "Comma-separated values",
            { blockedKind: "question", signal },
          );
          if (raw === undefined || signal.aborted) return { action: "cancel" };
          content[key] = raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        }
        continue;
      }

      if (propSchema.type === "number" || propSchema.type === "integer") {
        const defVal = typeof rec.default === "number" ? String(rec.default) : "";
        let parsed: number | undefined;
        while (!signal.aborted) {
          const raw = await ctx.ui.input(header, defVal || "Enter a number", {
            blockedKind: "question",
            signal,
          });
          if (raw === undefined || signal.aborted) return { action: "cancel" };
          const trimmed = raw.trim();
          if (!trimmed && !isRequired) break;
          const num =
            propSchema.type === "integer"
              ? Number.parseInt(trimmed, 10)
              : Number.parseFloat(trimmed);
          if (Number.isFinite(num)) {
            parsed = num;
            break;
          }
          ctx.ui.notify(`Please enter a valid ${propSchema.type}.`, "warning");
        }
        if (parsed !== undefined) {
          content[key] = parsed;
        }
        continue;
      }

      // Default: string (single-select enum/oneOf or free-text input)
      const enumOpts = extractEnumOptions(propSchema);
      if (enumOpts && enumOpts.length > 0) {
        const labels = enumOpts.map((o) => o.label);
        const picked = await ctx.ui.select(header, labels, {
          blockedKind: "question",
          signal,
        });
        if (!picked || signal.aborted) return { action: "cancel" };
        const idx = labels.indexOf(picked);
        const chosen = idx >= 0 ? enumOpts[idx] : undefined;
        if (chosen) {
          content[key] = chosen.value;
        }
        continue;
      }

      const defStr = typeof rec.default === "string" ? rec.default : "";
      const formatHint = typeof rec.format === "string" ? ` (${rec.format})` : "";
      const raw = await ctx.ui.input(
        header,
        defStr || `Type your answer${formatHint}`,
        { blockedKind: "question", signal },
      );
      if (raw === undefined || signal.aborted) return { action: "cancel" };
      const value = raw.trim() || defStr;
      if (value || isRequired) {
        content[key] = value;
      }
    }

    return { action: "accept", content };
  });
}
