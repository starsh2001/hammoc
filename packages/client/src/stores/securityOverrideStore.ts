/**
 * Story BS-49: the warning dialog shown where a security block stops an opening — a
 * network share link, an external image. `askSecurityOverride` answers false at once while
 * the security-override switch is off (blocked as before, no dialog); otherwise it shows
 * the dialog (SecurityOverrideDialog, mounted once in App) and answers the person's choice.
 * The HTML preview, which offers levels rather than yes/no, has its own dialog.
 */

import { create } from 'zustand';
import { usePreferencesStore } from './preferencesStore';

export type SecurityOverrideKind = 'networkShare' | 'externalImage';

interface PendingAsk {
  kind: SecurityOverrideKind;
  target: string;
  resolve: (open: boolean) => void;
}

interface SecurityOverrideStore {
  pending: PendingAsk | null;
  answer: (open: boolean) => void;
}

export const useSecurityOverrideStore = create<SecurityOverrideStore>((set, get) => ({
  pending: null,
  answer: (open) => {
    const pending = get().pending;
    set({ pending: null });
    pending?.resolve(open);
  },
}));

/** Is the security-override switch on? On unless turned off (owner 2026-12-23: warn by default). */
export function isSecurityOverrideEnabled(): boolean {
  return usePreferencesStore.getState().preferences.securityOverrideEnabled !== false;
}

/** Ask the person whether to open `target` past its block; false at once while the switch is off. */
export function askSecurityOverride(kind: SecurityOverrideKind, target: string): Promise<boolean> {
  if (!isSecurityOverrideEnabled()) return Promise.resolve(false);
  return new Promise((resolve) => {
    // A dialog still open is answered "no" — only the latest asking stands.
    useSecurityOverrideStore.getState().pending?.resolve(false);
    useSecurityOverrideStore.setState({ pending: { kind, target, resolve } });
  });
}
