/**
 * useServerPathExample - Example absolute project path in the SERVER's own path format.
 *
 * Project paths are paths on the machine Hammoc runs on, which is often not the machine
 * the browser runs on (remote access is the main way in). Guessing the format from the
 * browser's OS showed a Windows path to a Linux server and vice versa, so the example is
 * built from the server's home directory instead (the system browse answer always carries
 * it): `<home><sep>my-project`. Until that answer arrives — or when it fails — there is no
 * example rather than one that assumes an OS.
 */

import { useEffect, useState } from 'react';
import { systemBrowseApi } from '../services/api/systemBrowse';

const EXAMPLE_FOLDER = 'my-project';

// The server's home does not change while it runs — ask once per page load. A failed ask
// is forgotten so the next screen that needs it asks again.
let homePromise: Promise<string> | null = null;

function serverHome(): Promise<string> {
  if (!homePromise) {
    // Started inside a promise so any failure — thrown or rejected — lands in the catch below.
    homePromise = Promise.resolve().then(() => systemBrowseApi.browse()).then((res) => res.home);
    homePromise.catch(() => { homePromise = null; });
  }
  return homePromise;
}

/** `<home><sep>my-project`, with the separator the home path itself uses. */
export function pathExampleFromHome(home: string): string {
  const sep = home.includes('\\') ? '\\' : '/';
  const base = home.endsWith(sep) ? home.slice(0, -1) : home;
  return `${base}${sep}${EXAMPLE_FOLDER}`;
}

/** Reset the cached home (tests). */
export function resetServerPathExampleCache(): void {
  homePromise = null;
}

/** The example path, or '' while unknown. `enabled` defers the request until the input is shown. */
export function useServerPathExample(enabled = true): string {
  const [example, setExample] = useState('');

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    serverHome()
      .then((home) => { if (!cancelled && home) setExample(pathExampleFromHome(home)); })
      .catch(() => { /* no example — the browse button and server-side validation still work */ });
    return () => { cancelled = true; };
  }, [enabled]);

  return example;
}
