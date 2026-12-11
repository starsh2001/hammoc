/**
 * Stale-chunk recovery shared by the bootstrap listeners, the root ErrorBoundary and every
 * owned lazy load (Story BS-28).
 *
 * A lazily loaded chunk fails to fetch when the tab still runs an old build after a redeploy
 * (the hashed file is gone). One reload fixes that — the fresh index.html names the new chunks.
 * A chunk that is still missing after the reload is permanently broken, and reloading again
 * would loop, so each chunk gets ONE automatic reload per tab session.
 *
 * The guard is a set of chunk ids in sessionStorage (it survives the reload, not the tab).
 * An id leaves the set only when that same chunk later loads fine — never at boot, which is
 * what used to let a permanently broken chunk reload forever.
 *
 * Owned loads (`loadChunk` / `lazyChunk`) know their chunk id and decide for themselves:
 * reload once, or rethrow so the caller shows its error state (ErrorBoundary screen, English
 * fallback for a locale). Unowned dynamic imports fall through to the bootstrap listeners and
 * the ErrorBoundary, which key the guard off the error message (it carries the chunk URL in
 * Chromium and Firefox; not in Safari) and the running build.
 */

import { lazy, type ComponentType } from 'react';
import { deferReloadForUnsavedEdits } from './serviceWorkerUpdate';

const GUARD_KEY = 'chunk-reload-attempted';

const CHUNK_ERROR_MESSAGES = [
  'Failed to fetch dynamically imported module', // Chromium
  'error loading dynamically imported module', // Firefox
  'Importing a module script failed', // Safari
  'Unable to preload CSS for', // Vite preload helper
];

// Errors an owned load already decided on — the global listeners must not act on them twice.
const ownedErrors = new WeakSet<object>();

export function isChunkLoadError(error: unknown): boolean {
  const msg = (error as { message?: unknown } | null)?.message;
  return typeof msg === 'string' && CHUNK_ERROR_MESSAGES.some((m) => msg.includes(m));
}

export function isOwnedChunkError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ownedErrors.has(error);
}

/** The running build, named by the hashed entry script index.html loaded (changes on every deploy). */
function runningBuild(): string {
  return document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src ?? '';
}

/**
 * Guard id for an unowned failure: the message, which names the chunk URL where the browser
 * provides it, scoped to the running build. Safari's message carries no URL, so without the
 * build every unowned failure would share one id — never cleared (no owned load names it), so
 * the tab would get one automatic recovery for its whole session instead of one per deploy.
 */
export function chunkIdOfError(error: unknown): string {
  return `error:${runningBuild()}:${String((error as { message?: unknown } | null)?.message ?? '')}`;
}

function readGuard(): string[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(GUARD_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function writeGuard(ids: string[]): void {
  if (ids.length) sessionStorage.setItem(GUARD_KEY, JSON.stringify(ids));
  else sessionStorage.removeItem(GUARD_KEY);
}

// Several chunks can fail in the same moment (a language's namespaces, a page and its overlay);
// they all go on the guard, but the page reloads once.
let reloadStarted = false;

/**
 * Reload once for this chunk. Returns false when it already had its reload this session.
 *
 * Over an unsaved edit the reload waits for the user (the update banner asks them to save
 * first) and this returns true without spending the chunk's reload: an owned load then stays
 * pending, so only that piece of the screen waits while the editor stays reachable.
 */
export function reloadOnceForChunk(chunkId: string): boolean {
  const ids = readGuard();
  if (ids.includes(chunkId)) return false;
  if (deferReloadForUnsavedEdits()) return true;
  writeGuard([...ids, chunkId]);
  if (!reloadStarted) {
    reloadStarted = true;
    window.location.reload();
  }
  return true;
}

/** Test hook: a real reload starts a fresh module; tests reuse this one. */
export function __resetChunkReloadForTests(): void {
  reloadStarted = false;
}

/** The chunk loaded fine — a later failure of it (e.g. after the next deploy) may reload again. */
export function clearChunkReloadGuard(chunkId: string): void {
  const ids = readGuard();
  if (ids.includes(chunkId)) writeGuard(ids.filter((id) => id !== chunkId));
}

/**
 * Run a dynamic import under the reload-once guard. On a chunk failure the first time, the
 * page reloads and the returned promise never settles (nothing should render a failure while
 * the page is going away); the second time, the error is rethrown to the caller.
 */
export function loadChunk<T>(chunkId: string, load: () => Promise<T>): Promise<T> {
  return load().then(
    (mod) => {
      clearChunkReloadGuard(chunkId);
      return mod;
    },
    (error: unknown) => {
      if (!isChunkLoadError(error)) throw error;
      if (typeof error === 'object' && error !== null) ownedErrors.add(error);
      if (reloadOnceForChunk(chunkId)) return new Promise<never>(() => {});
      throw error;
    },
  );
}

/** `React.lazy` over `loadChunk` — a second failure reaches the ErrorBoundary's error screen. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors React.lazy's own constraint
export function lazyChunk<T extends ComponentType<any>>(chunkId: string, load: () => Promise<{ default: T }>) {
  return lazy(() => loadChunk(chunkId, load));
}
