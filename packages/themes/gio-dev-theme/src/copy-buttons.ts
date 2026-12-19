import { randomUUID } from "node:crypto";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  TuiAltScreen,
  stripTerminalSequences,
  visibleWidth,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

export const COPY_BUTTON_LABEL = "[Copy]";
const PATCH_KEY = Symbol.for("pi-theme-gio-dev.copy-buttons");
const RELEASE_TOLERANCE = 2;
const MAX_STORED_PAYLOADS = 500;

export interface CopyRegion {
  row: number;
  col: number;
  width: number;
  text: string;
}

interface PendingPress {
  owner: object;
  region: CopyRegion;
  x: number;
  y: number;
}

interface RawMouseEvent {
  button: number;
  x: number;
  y: number;
  release: boolean;
}

interface AltScreenInternals {
  children: TUI["children"];
  handleMouseEvent(event: RawMouseEvent): void;
  createMouseEvent(
    type: TuiMouseEvent["type"],
    button: number,
    x: number,
    y: number,
  ): TuiMouseEvent;
  resetTextSelection(): void;
  requestRender(): void;
}

interface MarkdownInternals {
  render(width: number): readonly string[];
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

interface MarkdownCopyState {
  source?: readonly string[];
  lines?: readonly string[];
  regions: CopyRegion[];
}

export interface CopyButtonController {
  /** Registers a copyable payload and returns a zero-width APC marker placed right before `[Copy]`. */
  createMarker(text: string): string;
  /** Returns whether clickable fullscreen copy buttons are currently active. */
  isActive(): boolean;
  /** Restores all patched prototypes cleanly (call on session_shutdown). */
  cleanup(): void;
}

function patchMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  replacement: T[K],
): () => void {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
  const original = target[key];
  target[key] = replacement;
  return () => {
    if (target[key] !== replacement) return;
    if (hadOwn) {
      target[key] = original;
    } else {
      Reflect.deleteProperty(target, key);
    }
  };
}

/**
 * Installs lightweight, reversible mouse hit-testing on Pi's fullscreen `Markdown`
 * renderer so `[Copy]` buttons placed in code/text card headers copy the raw code
 * on a single left click (modeled on OldSuns/pi-open-tui).
 */
export function installGioCopyButtons(options: {
  getTui: () => TUI | undefined;
  isEnabled: () => boolean;
}): CopyButtonController {
  const markerPrefix = `\x1b_gio-dev:cb:${randomUUID()}:`;
  const markerPattern = new RegExp(`${markerPrefix}(\\d+)\x07`, "g");

  const payloads = new Map<number, string>();
  let nextPayloadId = 1;

  const createMarker = (text: string): string => {
    const id = nextPayloadId++;
    payloads.set(id, text);
    if (payloads.size > MAX_STORED_PAYLOADS) {
      const oldest = payloads.keys().next().value;
      if (oldest !== undefined) payloads.delete(oldest);
    }
    return `${markerPrefix}${id}\x07`;
  };

  const markdownProto = Markdown.prototype as unknown as MarkdownInternals &
    Record<symbol, unknown>;
  const altScreenProto = TuiAltScreen.prototype as unknown as AltScreenInternals;

  if (
    markdownProto[PATCH_KEY] ||
    typeof markdownProto.render !== "function" ||
    typeof altScreenProto.handleMouseEvent !== "function" ||
    typeof altScreenProto.createMouseEvent !== "function"
  ) {
    return {
      createMarker,
      isActive: () => false,
      cleanup: () => {
        payloads.clear();
      },
    };
  }

  let installed = true;
  let pendingPress: PendingPress | undefined;
  const states = new WeakMap<object, MarkdownCopyState>();

  const isActive = () =>
    installed && options.isEnabled() && options.getTui()?.mode === "fullscreen";

  const performCopy = (text: string) => {
    const tui = options.getTui();
    const flash = (msg: string) => {
      if (installed && tui === options.getTui() && tui instanceof TuiAltScreen) {
        tui.flash(msg);
      }
    };
    copyToClipboard(text).then(
      () => flash("Copied!"),
      () => flash("Copy failed"),
    );
  };

  const handleMouseOnRegions = (
    owner: object,
    regions: readonly CopyRegion[],
    event: TuiMouseEvent,
  ): TuiMouseEventResult | undefined => {
    if (event.type === "press") {
      if (pendingPress?.owner === owner) pendingPress = undefined;
      if (event.button !== "left" || event.shift || event.alt || event.ctrl) {
        return undefined;
      }
      const hit = regions.find(
        (r) => event.y === r.row && event.x >= r.col && event.x < r.col + r.width,
      );
      if (hit) {
        pendingPress = { owner, region: hit, x: event.screenX, y: event.screenY };
      }
      return undefined;
    }

    if (
      pendingPress?.owner !== owner ||
      (event.type !== "drag" && event.type !== "release")
    ) {
      return undefined;
    }

    const activePress = pendingPress;
    const nearby =
      event.screenY === activePress.y &&
      Math.abs(event.screenX - activePress.x) <= RELEASE_TOLERANCE;
    const primary =
      event.button === "left" ||
      (event.type === "release" && event.button === "none");

    if (!nearby || !primary || event.shift || event.alt || event.ctrl) {
      pendingPress = undefined;
      return undefined;
    }
    if (event.type === "drag") return undefined;

    pendingPress = undefined;
    performCopy(activePress.region.text);
    return { handled: true, render: false };
  };

  const originalRender = markdownProto.render;
  const originalHandleMouse = markdownProto.handleMouse;
  const originalAltMouse = altScreenProto.handleMouseEvent;

  const restores = [
    patchMethod(altScreenProto, "handleMouseEvent", function (
      this: AltScreenInternals,
      raw,
    ) {
      if (!isActive() || this.children !== options.getTui()?.children) {
        pendingPress = undefined;
        return originalAltMouse.call(this, raw);
      }
      const motion = (raw.button & 32) !== 0;
      if (!raw.release && !motion) pendingPress = undefined;
      if (pendingPress && (raw.release || motion)) {
        const event = this.createMouseEvent(
          raw.release ? "release" : "drag",
          raw.button,
          raw.x,
          raw.y,
        );
        if (handleMouseOnRegions(pendingPress.owner, [], event)) {
          this.resetTextSelection();
          this.requestRender();
          return;
        }
      }
      return originalAltMouse.call(this, raw);
    }),

    patchMethod(markdownProto, "render", function (this: MarkdownInternals, width) {
      const nativeLines = originalRender.call(this, width);
      if (!installed) return nativeLines;

      let state = states.get(this);
      if (!state) {
        state = { regions: [] };
        states.set(this, state);
      }
      if (state.source === nativeLines && state.lines) {
        return state.lines;
      }

      const cleanedLines: string[] = [];
      const regions: CopyRegion[] = [];

      for (let row = 0; row < nativeLines.length; row += 1) {
        const line = nativeLines[row]!;
        if (!line.includes(markerPrefix)) {
          cleanedLines.push(line);
          continue;
        }

        let clean = "";
        let from = 0;
        for (const match of line.matchAll(markerPattern)) {
          clean += line.slice(from, match.index);
          from = match.index + match[0].length;
          const id = Number(match[1]);
          const payload = payloads.get(id);
          if (payload !== undefined) {
            const remainder = line.slice(from);
            const labelIndex = remainder.indexOf(COPY_BUTTON_LABEL);
            if (
              labelIndex >= 0 &&
              stripTerminalSequences(remainder.slice(0, labelIndex)) === ""
            ) {
              regions.push({
                row,
                col: visibleWidth(clean),
                width: COPY_BUTTON_LABEL.length,
                text: payload,
              });
            }
          }
        }
        cleanedLines.push(clean + line.slice(from));
      }

      state.source = nativeLines;
      state.lines = cleanedLines;
      state.regions = regions;
      return cleanedLines;
    }),

    patchMethod(markdownProto, "handleMouse", function (
      this: MarkdownInternals,
      event,
    ) {
      if (isActive()) {
        const state = states.get(this);
        if (state && state.regions.length > 0) {
          const result = handleMouseOnRegions(this, state.regions, event);
          if (result) return result;
        }
      }
      return originalHandleMouse?.call(this, event);
    }),
  ];

  markdownProto[PATCH_KEY] = true;

  return {
    createMarker,
    isActive,
    cleanup: () => {
      if (!installed) return;
      installed = false;
      pendingPress = undefined;
      for (const restore of restores.reverse()) {
        restore();
      }
      delete markdownProto[PATCH_KEY];
      payloads.clear();
    },
  };
}
