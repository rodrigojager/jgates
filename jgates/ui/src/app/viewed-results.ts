import { useEffect, useSyncExternalStore } from "react";
import { useShell } from "./shell-context";

const viewedInTab = new Set<string>();
const changeEvent = "jgates:result-viewed";

function storageKey(workspace?: string, run?: string | null) {
  return workspace && run ? `jgates:viewed-result:${workspace}:${run}` : null;
}

function isViewed(key: string | null) {
  if (!key) return false;
  if (viewedInTab.has(key)) return true;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function subscribe(refresh: () => void) {
  window.addEventListener(changeEvent, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(changeEvent, refresh);
    window.removeEventListener("storage", refresh);
  };
}

export function useResultViewed(workspace?: string, run?: string | null) {
  const key = storageKey(workspace, run);
  return useSyncExternalStore(subscribe, () => isViewed(key));
}

/** Both the live page and the stored report render ResultView. A background tab waits until it is visible. */
export function useMarkResultViewed(run?: string | null) {
  const { info } = useShell();
  const key = storageKey(info?.workspace.id, run);
  useEffect(() => {
    if (!key) return;
    const mark = () => {
      if (document.visibilityState !== "visible" || isViewed(key)) return;
      viewedInTab.add(key);
      try {
        localStorage.setItem(key, "1");
      } catch {
        // Keep the acknowledgement for this tab when browser storage is unavailable.
      }
      window.dispatchEvent(new Event(changeEvent));
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [key]);
}
