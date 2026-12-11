/**
 * Service worker registration and the reload a new version needs.
 *
 * The service worker activates a new build at once (sw.ts — skipWaiting + clients.claim), so every
 * open tab is then served by a worker that no longer has its bundle; the tab has to reload. That
 * reload used to be the PWA plugin's own (auto-update mode calls `location.reload()` itself), so a
 * tab holding an unsaved edit lost it the moment another tab picked up the new build (RU-13.6 v2
 * #5). The app registers the worker itself to own that decision: with no unsaved edit the tab
 * reloads as before; with one, the reload waits and a banner (AppUpdateBanner) asks the user to
 * save and then reload.
 */
import { create } from 'zustand';
import { hasUnsavedEdits } from './unsavedEdits';
import { debugLogger } from './debugLogger';

interface ServiceWorkerUpdateState {
  /** A new version is active but this tab's reload is waiting on an unsaved edit. */
  reloadDeferred: boolean;
}

export const useServiceWorkerUpdateStore = create<ServiceWorkerUpdateState>(() => ({
  reloadDeferred: false,
}));

/**
 * A new build is out and this tab should reload onto it. Over an unsaved edit the reload waits
 * for the user instead (the banner asks them to save first) and this returns true. Shared by the
 * service worker hand-over below and stale-chunk recovery (utils/chunkReload) — a tab left on the
 * old bundle fails every chunk it has not loaded yet, and that reload must not discard the edit
 * either.
 */
export function deferReloadForUnsavedEdits(): boolean {
  if (!hasUnsavedEdits()) return false;
  useServiceWorkerUpdateStore.setState({ reloadDeferred: true });
  return true;
}

/** A new service worker took control: reload, unless that would discard an unsaved edit. */
export function handleServiceWorkerActivated(): void {
  if (!deferReloadForUnsavedEdits()) window.location.reload();
}

/**
 * Register `sw.js` (production builds only — dev serves no service worker, as with the plugin's
 * own dev register). Same lifecycle reading as the plugin's auto-update mode: an `activated`
 * worker that replaces an earlier one (`isUpdate`) or was installed by another tab (`isExternal`)
 * means this tab runs an old bundle; the first install of all does not.
 */
export async function registerServiceWorker(): Promise<void> {
  if (import.meta.env.DEV || !('serviceWorker' in navigator)) return;
  try {
    // Loaded on demand so workbox-window stays out of the entry chunk.
    const { Workbox } = await import('workbox-window');
    const base = import.meta.env.BASE_URL;
    const wb = new Workbox(`${base}sw.js`, { scope: base });
    wb.addEventListener('activated', (event) => {
      if (event.isUpdate || event.isExternal) handleServiceWorkerActivated();
    });
    await wb.register();
  } catch (error) {
    debugLogger.error('Service worker registration failed', { error: String(error) });
  }
}
