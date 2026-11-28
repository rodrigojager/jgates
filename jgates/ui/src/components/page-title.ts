// The title of the page that is open, as its PageHeader shows it. The path in the top bar reads it, so the last item of
// the path is always the very text of the page's own title, and never a second name kept somewhere else.

let current: string | null = null;
const listeners = new Set<() => void>();

/** Called by PageHeader: the title it shows, or null when it leaves (or when its title is not plain text). */
export function publishPageTitle(title: string | null): void {
  if (title === current) return;
  current = title;
  for (const listener of listeners) listener();
}

export function subscribePageTitle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const currentPageTitle = (): string | null => current;
