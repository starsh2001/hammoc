/**
 * First-run setup code carried by the link the server prints at startup
 * (`/onboarding?setupCode=…`). Kept in sessionStorage so a reload of the
 * wizard keeps it, and taken out of the address bar once read so it does not
 * linger in history or screenshots.
 */

import { SETUP_CODE_QUERY_PARAM } from '@hammoc/shared';

const STORAGE_KEY = 'hammoc.setupCode';

/** The code from the current URL, else the one this tab already saw. */
export function peekSetupCode(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get(SETUP_CODE_QUERY_PARAM);
    return fromUrl ?? sessionStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Move a code found in the URL into sessionStorage and drop it from the address bar. */
export function takeSetupCodeFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get(SETUP_CODE_QUERY_PARAM);
    if (!fromUrl) return;
    sessionStorage.setItem(STORAGE_KEY, fromUrl);
    url.searchParams.delete(SETUP_CODE_QUERY_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Storage or history unavailable — the code stays typed in the field.
  }
}

/** The code is spent once setup succeeds. */
export function clearPendingSetupCode(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}
