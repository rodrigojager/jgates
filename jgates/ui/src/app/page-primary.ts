// The link of the primary action a screen shows, so the frame does not repeat it as a second primary. A screen
// declares it while mounted (usePagePrimaryLink); the top bar reads it (usePagePrimaryHref) and shows its own shortcut
// to the same place as a secondary button. One primary action per screen.
import { useEffect, useSyncExternalStore } from "react";

let current: string | null = null;
const listeners = new Set<() => void>();

function set(href: string | null): void {
  if (current === href) return;
  current = href;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Declares the href of this screen's primary action while the calling component is mounted (null: none). */
export function usePagePrimaryLink(href: string | null | undefined): void {
  useEffect(() => {
    if (!href) return;
    set(href);
    return () => {
      if (current === href) set(null);
    };
  }, [href]);
}

/** The href of the primary action the current screen shows, or null. */
export function usePagePrimaryHref(): string | null {
  return useSyncExternalStore(subscribe, () => current, () => null);
}
