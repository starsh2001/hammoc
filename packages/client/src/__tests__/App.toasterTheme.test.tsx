/**
 * RU-13.2 v2 verify5 #19 — the app's toast area follows the app theme. sonner defaults
 * to its own light theme and ignores the `.dark` class, so with no `theme` prop toasts
 * (and Hami small alerts, drawn by the same toaster) stayed white on a dark app.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { toast } from 'sonner';

const { theme, Null, noop } = vi.hoisted(() => ({
  theme: { resolved: 'dark' as 'dark' | 'light' },
  Null: () => null,
  noop: () => {},
}));

vi.mock('../stores/projectStore', () => ({
  useProjectStore: { getState: () => ({ subscribeSettingsSync: () => noop, subscribeRelocationEvents: () => noop }) },
}));
vi.mock('../stores/preferencesStore', () => ({
  usePreferencesStore: Object.assign(
    (select: (s: { loaded: boolean; preferences: object }) => unknown) => select({ loaded: false, preferences: {} }),
    { getState: () => ({ setAuthenticated: noop, init: async () => {} }) },
  ),
}));
vi.mock('../stores/accountStore', () => ({
  useAccountStore: { getState: () => ({ subscribe: () => noop, fetchInfo: async () => {} }) },
}));
vi.mock('../stores/diskSpaceStore', () => ({ useDiskSpaceStore: { getState: () => ({ subscribe: () => noop }) } }));
vi.mock('../stores/panelStore', () => ({ usePanelStore: { getState: () => ({ closeHamiWindow: noop }) } }));
vi.mock('../utils/debugLogger', () => ({ debugLogger: { setAuthenticated: noop } }));
vi.mock('../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: theme.resolved }) }));
vi.mock('../hooks/useAppResumeRecovery', () => ({ useAppResumeRecovery: noop }));
vi.mock('../hooks/useScreenPresence', () => ({ useScreenPresence: noop }));
vi.mock('../hooks/useHamiAlerts', () => ({ useHamiAlerts: noop }));
vi.mock('../hooks/useProjectRelocationRedirect', () => ({ useProjectRelocationRedirect: noop }));
vi.mock('../hooks/useProjectDeletedRedirect', () => ({ useProjectDeletedRedirect: noop }));
vi.mock('../components/AuthGuard', () => ({ AuthGuard: Null }));
vi.mock('../components/PublicRoute', () => ({ PublicRoute: Null }));
vi.mock('../layouts/ProjectTabLayout', () => ({ ProjectTabLayout: Null }));
vi.mock('../components/editor/TextEditor', () => ({ TextEditor: Null }));
vi.mock('../components/editor/ExpandedTextEditor', () => ({ ExpandedTextEditor: Null }));
vi.mock('../components/viewer/ImageViewer', () => ({ ImageViewer: Null }));
vi.mock('../components/viewer/LazyViewers', () => ({ LazyViewers: Null }));
vi.mock('../components/AppUpdateBanner', () => ({ AppUpdateBanner: Null }));

import App from '../App';

async function toasterTheme(): Promise<string | null> {
  const { unmount } = render(<App />);
  act(() => {
    toast('hello');
  });
  // sonner adds the toast (and only then renders its list) on a timer.
  const list = await waitFor(() => {
    const el = document.querySelector('[data-sonner-toaster]');
    expect(el).not.toBeNull();
    return el as Element;
  });
  const value = list.getAttribute('data-theme');
  unmount();
  return value;
}

describe('App shell — toasts follow the app theme (RU-13.2 v2 verify5 #19)', () => {
  it('app dark: the toast list renders with the dark theme', async () => {
    theme.resolved = 'dark';
    expect(await toasterTheme()).toBe('dark');
  });

  it('app light: the toast list renders with the light theme', async () => {
    theme.resolved = 'light';
    expect(await toasterTheme()).toBe('light');
  });
});
