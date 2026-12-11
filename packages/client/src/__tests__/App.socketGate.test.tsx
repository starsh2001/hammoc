/**
 * RU-03.1 v2 verify6 new-A — the app shell opens the socket only on a signed-in session.
 *
 * The login and onboarding screens used to connect the socket as soon as the app-root
 * subscriptions created it; the server refused it, and the teardown of the refused
 * connection left a polling 400 and a WebSocket warning in the console. A tab coming back
 * from the background on those screens re-opened it the same way (resume recovery).
 *
 * Real socket service and resume recovery; only the socket.io transport is a mock, where
 * `opens` counts connection starts (`autoConnect` at creation and `connect()`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';

type MockSocket = {
  opens: number;
  active: boolean;
  connected: boolean;
  disconnect: ReturnType<typeof vi.fn>;
  fire: (event: string, arg?: unknown) => void;
};

const { created, Null, noop } = vi.hoisted(() => ({
  created: [] as MockSocket[],
  Null: () => null,
  noop: () => {},
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn((_url: string, options: { autoConnect?: boolean }) => {
    const listeners = new Map<string, Array<(arg?: unknown) => void>>();
    const socket = {
      opens: 0,
      active: false,
      connected: false,
      id: 'sock',
      on: (event: string, cb: (arg?: unknown) => void) => {
        listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      },
      off: (event: string, cb?: (arg?: unknown) => void) => {
        listeners.set(event, (listeners.get(event) ?? []).filter((l) => cb && l !== cb));
      },
      fire: (event: string, arg?: unknown) => {
        for (const l of [...(listeners.get(event) ?? [])]) l(arg);
      },
      emit: vi.fn(),
      io: { on: () => {}, off: () => {} },
      connect: vi.fn(() => { socket.opens += 1; socket.active = true; }),
      disconnect: vi.fn(() => { socket.active = false; socket.connected = false; }),
    };
    if (options.autoConnect !== false) { socket.opens += 1; socket.active = true; }
    created.push(socket);
    return socket;
  }),
}));

vi.mock('../stores/projectStore', () => ({
  useProjectStore: { getState: () => ({ subscribeSettingsSync: () => noop, subscribeRelocationEvents: () => noop }) },
}));
vi.mock('../stores/preferencesStore', () => ({
  usePreferencesStore: Object.assign(
    (select: (s: { loaded: boolean; preferences: object }) => unknown) => select({ loaded: false, preferences: {} }),
    { getState: () => ({ setAuthenticated: noop, init: async () => {}, preferences: {} }) },
  ),
}));
vi.mock('../stores/accountStore', () => ({
  useAccountStore: { getState: () => ({ subscribe: () => noop, fetchInfo: async () => {} }) },
}));
vi.mock('../stores/diskSpaceStore', () => ({ useDiskSpaceStore: { getState: () => ({ subscribe: () => noop }) } }));
vi.mock('../stores/panelStore', () => ({ usePanelStore: { getState: () => ({ closeHamiWindow: noop }) } }));
vi.mock('../utils/debugLogger', () => ({
  debugLogger: { setAuthenticated: noop, warn: noop, error: noop },
  debugLog: { reconnect: noop },
}));
vi.mock('../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('../hooks/useScreenPresence', () => ({ useScreenPresence: noop }));
vi.mock('../hooks/useHamiAlerts', () => ({ useHamiAlerts: noop }));
vi.mock('../hooks/useProjectRelocationRedirect', () => ({ useProjectRelocationRedirect: noop }));
vi.mock('../hooks/useProjectDeletedRedirect', () => ({ useProjectDeletedRedirect: noop }));
vi.mock('../components/AuthGuard', () => ({ AuthGuard: Null }));
vi.mock('../components/PublicRoute', () => ({ PublicRoute: Null }));
vi.mock('../pages/OnboardingWizardPage', () => ({ OnboardingWizardPage: Null }));
vi.mock('../layouts/ProjectTabLayout', () => ({ ProjectTabLayout: Null }));
vi.mock('../components/editor/TextEditor', () => ({ TextEditor: Null }));
vi.mock('../components/editor/ExpandedTextEditor', () => ({ ExpandedTextEditor: Null }));
vi.mock('../components/viewer/ImageViewer', () => ({ ImageViewer: Null }));
vi.mock('../components/viewer/LazyViewers', () => ({ LazyViewers: Null }));
vi.mock('../components/AppUpdateBanner', () => ({ AppUpdateBanner: Null }));
vi.mock('sonner', () => ({ Toaster: Null, toast: {} }));
vi.mock('../services/api/auth', () => ({ authApi: { status: vi.fn() } }));

import App from '../App';
import { getSocket } from '../services/socket';
import { useAuthStore } from '../stores/authStore';
import { useTerminalStore } from '../stores/terminalStore';
import { authApi } from '../services/api/auth';

function socket(): MockSocket {
  return created[0];
}

describe('App shell — the socket connects only when signed in (RU-03.1 v2 verify6 new-A)', () => {
  beforeEach(() => {
    act(() => useAuthStore.setState({ isAuthenticated: false }));
    // The app-root subscriptions (account events, settings sync) create the singleton on
    // mount, signed in or not — stand in for them so there is a socket to (not) connect.
    getSocket();
    Object.assign(socket(), { opens: 0, active: false, connected: false });
    socket().disconnect.mockClear();
  });

  it('signed out (login / onboarding): the socket is never opened, even on resume', () => {
    window.history.pushState({}, '', '/login');
    render(<App />);

    act(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    });

    expect(socket().opens).toBe(0);
  });

  it('opens once on sign-in and drops it on sign-out', () => {
    window.history.pushState({}, '', '/login');
    render(<App />);

    act(() => useAuthStore.setState({ isAuthenticated: true }));
    expect(socket().opens).toBe(1);

    act(() => useAuthStore.setState({ isAuthenticated: false }));
    expect(socket().active).toBe(false);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(socket().opens).toBe(1);
  });
});

// RU-03.1 v2 #27: the screens without the connection-status hook (settings, the project
// list, onboarding) recover a server-side disconnect and a refused session the same way the
// chat and project screens do — the recovery is on the socket, not in a screen hook.
describe('App shell — a server-side disconnect is recovered on any screen (RU-03.1 v2 #27)', () => {
  beforeEach(() => {
    act(() => useAuthStore.setState({ isAuthenticated: false }));
    getSocket();
    Object.assign(socket(), { opens: 0, active: false, connected: false });
    socket().disconnect.mockClear();
  });

  it.each(['/settings/backup', '/'])(
    'on %s: reconnects after the server cuts the socket, then signs out on a refused session',
    async (path) => {
      window.history.pushState({}, '', path);
      render(<App />);
      act(() => useAuthStore.setState({ isAuthenticated: true }));
      Object.assign(socket(), { connected: true, active: true });
      const opensBefore = socket().opens;

      // The password changed on another device: the server disconnects every socket.
      act(() => {
        Object.assign(socket(), { connected: false, active: false });
        socket().fire('disconnect', 'io server disconnect');
      });
      expect(socket().opens).toBe(opensBefore + 1);

      // The reconnect is refused — the sign-in state is re-read and drops to signed out.
      vi.mocked(authApi.status).mockResolvedValue({
        authenticated: false,
        passwordConfigured: true,
      } as never);
      await act(async () => {
        Object.assign(socket(), { active: false });
        socket().fire('connect_error', new Error('Unauthorized'));
      });

      expect(authApi.status).toHaveBeenCalledTimes(1);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      vi.mocked(authApi.status).mockClear();
    },
  );
});

// RU-12.2 v2 verify16 #33: the tab row and quick panel hide the terminal tab from the
// server's availability notice — heard app-wide while signed in, not by terminal screens.
describe('App shell — terminal availability is heard while signed in (RU-12.2 v2 verify16 #33)', () => {
  it('subscribes on sign-in and unsubscribes on sign-out', () => {
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    useTerminalStore.setState({ subscribeTerminalAccess: subscribe });
    act(() => useAuthStore.setState({ isAuthenticated: false }));
    window.history.pushState({}, '', '/login');
    render(<App />);
    expect(subscribe).not.toHaveBeenCalled();

    act(() => useAuthStore.setState({ isAuthenticated: true }));
    expect(subscribe).toHaveBeenCalledTimes(1);

    act(() => useAuthStore.setState({ isAuthenticated: false }));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
