/**
 * Auth Store - Zustand store for authentication state
 * [Source: Story 2.2 - Task 5, Story 2.3 - Task 4]
 */

import { create } from 'zustand';
import { LOGIN_ERRORS, type RateLimitInfo } from '@hammoc/shared';
import { authApi } from '../services/api/auth';
import { ApiError, setUnauthorizedHandler } from '../services/api/client';
import { disconnectSocket, setSocketSessionRefusedHandler } from '../services/socket';
import i18n from '../i18n';

interface AuthState {
  isAuthenticated: boolean;
  isPasswordConfigured: boolean | null;
  /**
   * The auth STATUS is not known yet (initial check, logout). Route guards swap their children
   * for a spinner on it — so a password submission must not raise it: that unmounted the login
   * screen mid-attempt and reset its local choices (a "keep me signed in" switched off came
   * back on after a failed try). Submissions use {@link isSubmitting}.
   */
  isLoading: boolean;
  /** A password login or first-password setup request is in flight. */
  isSubmitting: boolean;
  error: string | null;
  rateLimitInfo: RateLimitInfo | null;
  /**
   * True when the initial auth check could not reach the server at all
   * (network failure, server down, proxy error). Distinct from "not
   * authenticated" — guards must show a retry screen, not the login page.
   */
  isServerUnreachable: boolean;
  /**
   * The signed-in session used a password shorter than the current minimum
   * (chosen under an older one) — the app asks the user to change it.
   */
  passwordBelowPolicy: boolean;
}

interface AuthActions {
  login: (password: string, rememberMe?: boolean) => Promise<boolean>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<void>;
  /** Force re-check auth (bypasses hasCheckedAuth guard). Used on app resume. */
  recheckAuth: () => Promise<void>;
  setupPassword: (password: string, confirmPassword: string, setupCode: string) => Promise<boolean>;
  clearError: () => void;
}

type AuthStore = AuthState & AuthActions;

// Module-level dedup: stores the in-flight checkAuth promise so concurrent
// callers share one request instead of causing a mount/unmount loop
// (PublicRoute hides children while isLoading → LoginPage unmounts →
//  remounts → calls checkAuth again → isLoading:true → cycle repeats).
let checkAuthPromise: Promise<void> | null = null;
let hasCheckedAuth = false;
// Bumped by every action that decides the auth state itself (login, setup, logout, a 401). A
// background re-check captures it before asking and drops its answer when it moved: a status
// read that left before a login completed would otherwise sign the user straight back out.
let authEpoch = 0;

/** Reset the checkAuth cache so the next checkAuth() refetches status. */
export function resetAuthCheckCache(): void {
  hasCheckedAuth = false;
}

export const useAuthStore = create<AuthStore>((set) => ({
  // Initial state - isLoading starts true to prevent premature redirects on page refresh
  isAuthenticated: false,
  isPasswordConfigured: null,
  isLoading: true,
  isSubmitting: false,
  error: null,
  rateLimitInfo: null,
  isServerUnreachable: false,
  passwordBelowPolicy: false,

  // Actions
  login: async (password: string, rememberMe: boolean = true): Promise<boolean> => {
    set({ isSubmitting: true, error: null, rateLimitInfo: null });

    try {
      const result = await authApi.login({ password, rememberMe });
      authEpoch++;
      set({
        isAuthenticated: true,
        isSubmitting: false,
        passwordBelowPolicy: result?.passwordBelowPolicy === true,
      });
      // The socket connects from the signed-in state (App → setSocketConnectionAllowed).
      return true;
    } catch (err) {
      if (err instanceof ApiError) {
        // The server has no password (never set, or its config was deleted while this screen
        // was open): this is not a wrong password — record it so the route guard sends the
        // user to first-run setup.
        if (err.code === LOGIN_ERRORS.PASSWORD_NOT_CONFIGURED.code) {
          set({ isPasswordConfigured: false, isAuthenticated: false, isSubmitting: false });
        } else if (err.status === 429 && err.details) {
          // Handle rate limit (429)
          set({
            error: err.message,
            rateLimitInfo: err.details as RateLimitInfo,
            isSubmitting: false,
          });
        } else {
          // Handle other errors (401, etc.)
          set({
            error: err.message,
            isSubmitting: false,
          });
        }
      } else {
        set({
          error: i18n.t('notification:auth.loginError'),
          isSubmitting: false,
        });
      }
      return false;
    }
  },

  logout: async (): Promise<void> => {
    authEpoch++;
    set({ isLoading: true });

    // Disconnect WebSocket before logout
    disconnectSocket();

    try {
      await authApi.logout();
    } catch {
      // Ignore logout errors
    } finally {
      resetAuthCheckCache();
      set({
        isAuthenticated: false,
        isLoading: false,
        error: null,
        rateLimitInfo: null,
        passwordBelowPolicy: false,
      });
    }
  },

  checkAuth: (): Promise<void> => {
    // Already checked — skip (prevents mount/unmount loop between
    // PublicRoute and LoginPage).
    if (hasCheckedAuth) return Promise.resolve();
    // Deduplicate concurrent calls
    if (checkAuthPromise) return checkAuthPromise;

    set({ isLoading: true });

    checkAuthPromise = authApi
      .status()
      .then(({ authenticated, passwordConfigured, passwordBelowPolicy }) => {
        // Only a real server answer counts as "checked" — a failed probe must
        // stay retryable (the retry screen calls checkAuth again).
        hasCheckedAuth = true;
        set({
          isAuthenticated: authenticated,
          isPasswordConfigured: passwordConfigured,
          isServerUnreachable: false,
          isLoading: false,
          passwordBelowPolicy: authenticated && passwordBelowPolicy === true,
        });
      })
      .catch(() => {
        // /auth/status never rejects for "not logged in" (it answers 200 with
        // authenticated:false), so a rejection means the server is unreachable
        // or broken. Don't touch isAuthenticated — we simply don't know.
        set({ isServerUnreachable: true, isLoading: false });
      })
      .finally(() => {
        checkAuthPromise = null;
      });

    return checkAuthPromise;
  },

  recheckAuth: async (): Promise<void> => {
    const epoch = authEpoch;
    try {
      const { authenticated, passwordConfigured, passwordBelowPolicy } = await authApi.status();
      if (epoch !== authEpoch) return;
      set({
        isAuthenticated: authenticated,
        isPasswordConfigured: passwordConfigured,
        passwordBelowPolicy: authenticated && passwordBelowPolicy === true,
      });
    } catch {
      // Network error (e.g. mobile resume, unstable connection) — keep current
      // auth state. Only the server's explicit rejection should clear auth.
      // The user's cookie may still be valid; clearing auth here causes a
      // false logged-out state that only resolves on manual page refresh.
    }
  },

  setupPassword: async (password: string, confirmPassword: string, setupCode: string): Promise<boolean> => {
    set({ isSubmitting: true, error: null, rateLimitInfo: null });

    try {
      await authApi.setup({ password, confirmPassword, setupCode });
      authEpoch++;
      set({ isAuthenticated: true, isPasswordConfigured: true, isSubmitting: false, passwordBelowPolicy: false });
      return true;
    } catch (err) {
      if (err instanceof ApiError) {
        // The setup code is throttled like a password — surface the countdown.
        if (err.status === 429 && err.details) {
          set({ error: err.message, rateLimitInfo: err.details as RateLimitInfo, isSubmitting: false });
        } else {
          set({ error: err.message, isSubmitting: false });
        }
      } else {
        set({ error: i18n.t('notification:auth.setupPasswordError'), isSubmitting: false });
      }
      return false;
    }
  },

  clearError: (): void => {
    set({ error: null, rateLimitInfo: null });
  },
}));

// Register global 401 handler: when any authenticated API call returns 401,
// clear auth state so AuthGuard can redirect to /login. `hasCheckedAuth` is
// reset so the next mount refetches status instead of using the stale cache.
setUnauthorizedHandler(() => {
  if (!useAuthStore.getState().isAuthenticated) return;
  authEpoch++;
  resetAuthCheckCache();
  disconnectSocket();
  useAuthStore.setState({ isAuthenticated: false, isLoading: false, passwordBelowPolicy: false });
});

// The server refused the socket's session (e.g. the password was changed on another
// device): re-read the auth state so the guards move whichever screen is open to the
// login page instead of leaving it on a dead connection (RU-03.1 v2 #27).
setSocketSessionRefusedHandler(() => {
  void useAuthStore.getState().recheckAuth();
});
