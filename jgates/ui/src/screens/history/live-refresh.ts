import { useEffect, useRef } from "react";

const EVERY_MS = 5000;

/**
 * Asks again every few seconds while `active` (a row of the list is still running), so the list shows how it ended without
 * a reload. Nothing is asked while the page is hidden or an answer is on its way; a try that fails waits for the next one,
 * keeping the list on screen. `ask` puts its answer in place, unless its signal was aborted meanwhile.
 */
export function useLiveRefresh(active: boolean, ask: (signal: AbortSignal) => Promise<void>): void {
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    let asking = false;
    const timer = setInterval(() => {
      if (asking || document.visibilityState !== "visible") return;
      asking = true;
      latest
        .current(abort.signal)
        .catch(() => undefined)
        .finally(() => {
          asking = false;
        });
    }, EVERY_MS);
    return () => {
      clearInterval(timer);
      abort.abort();
    };
  }, [active]);
}
