/**
 * RU-09.2.1 v2 #15 — the app shell subscribes to project relocation events only while
 * signed in. The subscription starts with a session-guarded read; mounted on the login or
 * onboarding screen it only sent a request bound to fail with a 401 (a console error on
 * every such screen).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';

const { subscribeRelocationEvents, unsubscribeRelocation, Null, noop } = vi.hoisted(() => {
  const unsubscribeRelocation = vi.fn();
  return {
    unsubscribeRelocation,
    subscribeRelocationEvents: vi.fn(() => unsubscribeRelocation),
    Null: () => null,
    noop: () => {},
  };
});

vi.mock('../stores/projectStore', () => ({
  useProjectStore: { getState: () => ({ subscribeSettingsSync: () => noop, subscribeRelocationEvents }) },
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
vi.mock('../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('../hooks/useAppResumeRecovery', () => ({ useAppResumeRecovery: noop }));
vi.mock('../hooks/useScreenPresence', () => ({ useScreenPresence: noop }));
vi.mock('../hooks/useHamiAlerts', () => ({ useHamiAlerts: noop }));
vi.mock('../hooks/useProjectRelocationRedirect', () => ({ useProjectRelocationRedirect: noop }));
vi.mock('../components/AuthGuard', () => ({ AuthGuard: Null }));
vi.mock('../components/PublicRoute', () => ({ PublicRoute: Null }));
vi.mock('../layouts/ProjectTabLayout', () => ({ ProjectTabLayout: Null }));
vi.mock('../components/editor/TextEditor', () => ({ TextEditor: Null }));
vi.mock('../components/editor/ExpandedTextEditor', () => ({ ExpandedTextEditor: Null }));
vi.mock('../components/viewer/ImageViewer', () => ({ ImageViewer: Null }));
vi.mock('../components/viewer/LazyViewers', () => ({ LazyViewers: Null }));
vi.mock('../components/AppUpdateBanner', () => ({ AppUpdateBanner: Null }));
vi.mock('sonner', () => ({ Toaster: Null, toast: {} }));

import App from '../App';
import { useAuthStore } from '../stores/authStore';

describe('App shell — relocation events follow the login (RU-09.2.1 v2 #15)', () => {
  beforeEach(() => {
    subscribeRelocationEvents.mockClear();
    unsubscribeRelocation.mockClear();
    useAuthStore.setState({ isAuthenticated: false });
  });

  it('signed out: no subscription, so no session-guarded read', () => {
    render(<App />);
    expect(subscribeRelocationEvents).not.toHaveBeenCalled();
  });

  it('subscribes once on sign-in and lets go on sign-out', () => {
    render(<App />);
    act(() => useAuthStore.setState({ isAuthenticated: true }));
    expect(subscribeRelocationEvents).toHaveBeenCalledTimes(1);

    act(() => useAuthStore.setState({ isAuthenticated: false }));
    expect(unsubscribeRelocation).toHaveBeenCalledTimes(1);
    expect(subscribeRelocationEvents).toHaveBeenCalledTimes(1);
  });

  it('already signed in at load: subscribes right away', () => {
    useAuthStore.setState({ isAuthenticated: true });
    render(<App />);
    expect(subscribeRelocationEvents).toHaveBeenCalledTimes(1);
  });
});
