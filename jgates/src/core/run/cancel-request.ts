// Cancelling a Quality run from another process. Whoever may stop a run it did not start (the local server, for a run
// started from a terminal or by another server) writes cancel-request.json in the run folder; the run looks for it
// while it executes and cancels itself exactly as on Ctrl+C: its tools and containers are stopped, the partial result
// is written and the run ends as cancelled. No signal is needed, so this also works on Windows, where a process cannot
// handle a termination signal sent to it. Sequences and Semantic runs do the same with a file of the same name in
// their own folders (core/sequence/store.ts, core/semantic/store.ts).
import fs from "node:fs";
import path from "node:path";
import { renameWithRetry } from "../fs-retry/index.js";

export const RUN_CANCEL_FILE = "cancel-request.json";
/** How often a run looks for the request (the same pace as a sequence and a Semantic run). */
export const RUN_CANCEL_POLL_MS = 250;

/**
 * Asks the run of `runDir` to stop. Written through a temporary file and a rename, so the run never reads half a
 * document. `target` is the pid the request was meant for (the one the heartbeat named), kept for diagnosis.
 */
export function writeRunCancelRequest(runDir: string, options: { reason?: string; target?: number; now?: Date } = {}): void {
  const file = path.join(runDir, RUN_CANCEL_FILE);
  const doc = {
    schemaVersion: 1,
    requestedAt: (options.now ?? new Date()).toISOString(),
    reason: options.reason ?? "cancel requested",
    pid: process.pid,
    ...(options.target !== undefined ? { target: options.target } : {}),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  renameWithRetry(tmp, file);
}

/** The request left in the run folder, or null. A file that cannot be read is still a request: the file is the order. */
export function readRunCancelRequest(runDir: string): { reason: string } | null {
  const file = path.join(runDir, RUN_CANCEL_FILE);
  if (!fs.existsSync(file)) return null;
  let reason: unknown;
  try {
    reason = (JSON.parse(fs.readFileSync(file, "utf8")) as { reason?: unknown } | null)?.reason;
  } catch {
    reason = undefined;
  }
  return { reason: typeof reason === "string" && reason !== "" ? reason : "cancel requested" };
}

export interface RunCancellation {
  /** Aborted by the caller's signal or by the request file, whichever comes first; the reason is a short text. */
  signal: AbortSignal;
  /** Starts looking for the request file (and looks once at once). */
  watch(pollMs?: number): void;
  /** Stops looking and lets go of the caller's signal. */
  stop(): void;
}

/** The cancellation of one run: the caller's signal (Ctrl+C, SIGTERM) or the request file in the run folder. */
export function runCancellation(runDir: string, caller?: AbortSignal): RunCancellation {
  const controller = new AbortController();
  const abort = (reason: string): void => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const onCaller = (): void => {
    const r = caller?.reason;
    abort(typeof r === "string" ? r : r instanceof Error ? r.message : "cancel");
  };
  if (caller?.aborted) onCaller();
  else caller?.addEventListener("abort", onCaller, { once: true });
  let timer: NodeJS.Timeout | null = null;
  const stopWatching = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  const look = (): void => {
    if (controller.signal.aborted) return stopWatching();
    const request = readRunCancelRequest(runDir);
    if (!request) return;
    stopWatching();
    abort(request.reason);
  };
  return {
    signal: controller.signal,
    watch(pollMs = RUN_CANCEL_POLL_MS): void {
      if (timer || controller.signal.aborted) return;
      timer = setInterval(look, pollMs);
      // Looking for a request never keeps the process alive by itself.
      timer.unref();
      look();
    },
    stop(): void {
      stopWatching();
      caller?.removeEventListener("abort", onCaller);
    },
  };
}
