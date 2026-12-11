import React from 'react';
import ReactDOM from 'react-dom/client';
import { i18nReady } from './i18n'; // i18n initialization (Epic 22) — must be before App
import App from './App';
import { chunkIdOfError, isChunkLoadError, isOwnedChunkError, reloadOnceForChunk } from './utils/chunkReload';
import { registerServiceWorker } from './utils/serviceWorkerUpdate';
import './index.css';

// PWA: a new service worker reloads the tab unless that would lose an unsaved edit (utils/serviceWorkerUpdate)
void registerServiceWorker();

// Stale-chunk recovery for dynamic imports that are not owned by loadChunk/lazyChunk (those
// decide for themselves). One automatic reload per failing chunk per tab session — the guard
// is cleared only when that chunk later loads, never at boot (see utils/chunkReload).
function reloadForUnownedChunkError(error: unknown) {
  if (isChunkLoadError(error) && !isOwnedChunkError(error)) reloadOnceForChunk(chunkIdOfError(error));
}

// Vite's preload helper fires this, then rethrows into the importer. Owned loads mark the error
// in their own catch, which runs after this listener — so decide on the next task.
window.addEventListener('vite:preloadError', (event) => {
  const error = (event as Event & { payload?: unknown }).payload;
  setTimeout(() => reloadForUnownedChunkError(error), 0);
});

// Unhandled rejections from bare dynamic imports
window.addEventListener('unhandledrejection', (event) => {
  reloadForUnownedChunkError(event.reason);
});

// First render waits for the active language's chunks (Story BS-28): the UI's `t()` calls assume
// their resources are present, so rendering earlier would flash English or raw keys.
// i18nReady never rejects — a failed locale load renders on the English fallback.
void i18nReady.then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
