import { useSyncExternalStore } from "react";

const dockedCounts = new Map<string, number>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/**
 * Mark a thread's browser stream as hosted in the docked side tab while mounted.
 * Reference-counted so StrictMode double-mounts release cleanly.
 */
export function acquireDockedBrowser(threadId: string): () => void {
  dockedCounts.set(threadId, (dockedCounts.get(threadId) ?? 0) + 1);
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (dockedCounts.get(threadId) ?? 1) - 1;
    if (next <= 0) dockedCounts.delete(threadId);
    else dockedCounts.set(threadId, next);
    notify();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useIsBrowserDocked(threadId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (dockedCounts.get(threadId) ?? 0) > 0,
    () => false,
  );
}
