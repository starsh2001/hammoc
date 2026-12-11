/**
 * Unsaved edits — one place that knows whether this tab holds typing not yet saved anywhere.
 *
 * A reload the user did not ask for (a new service worker taking over — utils/serviceWorkerUpdate)
 * must not throw such typing away. Each screen that keeps a buffer only in memory registers a
 * probe; the question is asked at the moment a reload is due, so a probe reads live state and
 * nothing has to be kept in sync.
 */
import { useEffect } from 'react';

const probes = new Set<() => boolean>();

/** Register a probe answering "is there an unsaved edit right now". Returns its removal. */
export function registerUnsavedEditProbe(probe: () => boolean): () => void {
  probes.add(probe);
  return () => {
    probes.delete(probe);
  };
}

export function hasUnsavedEdits(): boolean {
  for (const probe of probes) {
    if (probe()) return true;
  }
  return false;
}

/** For component-local buffers: counts as an unsaved edit while `dirty` holds and the component is mounted. */
export function useUnsavedEdit(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    return registerUnsavedEditProbe(() => true);
  }, [dirty]);
}
