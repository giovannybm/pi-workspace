/**
 * Process-wide FIFO lock for interactive Pi dialogs (`ctx.ui.select/confirm/input`).
 *
 * Pi's TUI renders one extension dialog at a time; an overlapping call replaces the
 * active dialog and leaves the previous promise unresolved. Keyed via `Symbol.for`
 * (compatible with EstebanForge's `pi-antigravity-bridge` convention) so concurrent
 * permission requests, elicitation questions, and swarm workers serialize cleanly.
 */
const DIALOG_LOCK = Symbol.for("pi-me.dialog-lock");

interface DialogQueue {
  tail: Promise<void>;
}

function getDialogQueue(): DialogQueue {
  const host = globalThis as typeof globalThis & Record<symbol, unknown>;
  const existing = host[DIALOG_LOCK] as DialogQueue | undefined;
  if (existing) return existing;
  const created: DialogQueue = { tail: Promise.resolve() };
  host[DIALOG_LOCK] = created;
  return created;
}

export async function withDialogLock<T>(run: () => Promise<T>): Promise<T> {
  const queue = getDialogQueue();
  const previous = queue.tail;
  let release!: () => void;
  queue.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await run();
  } finally {
    release();
  }
}
