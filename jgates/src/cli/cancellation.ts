// Ctrl+C for the commands that run something: the first signal asks the work to stop, a second one exits at once.

/** The exit code of a command its user stopped. */
export const EXIT_CANCELLED = 130;

/**
 * Runs `work` with SIGINT (Ctrl+C), SIGTERM (the local server's cancel) and SIGHUP turned into an abort of the signal it
 * gets, whose reason is the name of the signal: the work stops the processes it started and keeps its partial evidence.
 * A second signal while it is stopping exits at once.
 */
export async function withCancellation<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (name: NodeJS.Signals): void => {
    if (controller.signal.aborted) process.exit(EXIT_CANCELLED);
    controller.abort(name);
  };
  for (const name of signals) process.on(name, onSignal);
  try {
    return await work(controller.signal);
  } finally {
    for (const name of signals) process.off(name, onSignal);
  }
}