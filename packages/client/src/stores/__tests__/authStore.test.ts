/**
 * Auth Store Tests
 * [Source: Story 2.2 - Task 11, Story 2.3 - Task 10]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAuthStore, resetAuthCheckCache } from '../authStore';
import { ApiError } from '../../services/api/client';

// Mock the auth API
vi.mock('../../services/api/auth', () => ({
  authApi: {
    login: vi.fn(),
    logout: vi.fn(),
    status: vi.fn(),
    setup: vi.fn(),
  },
}));

import { authApi } from '../../services/api/auth';

describe('useAuthStore', () => {
  beforeEach(() => {
    // Reset store state
    useAuthStore.setState({
      isAuthenticated: false,
      isPasswordConfigured: null,
      isLoading: false,
      isSubmitting: false,
      error: null,
      rateLimitInfo: null,
      isServerUnreachable: false,
      passwordBelowPolicy: false,
    });
    resetAuthCheckCache();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('initial state', () => {
    it('should have correct initial state', () => {
      const state = useAuthStore.getState();
      expect(state.isAuthenticated).toBe(false);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
      expect(state.rateLimitInfo).toBeNull();
    });
  });

  describe('login', () => {
    it('should set isAuthenticated to true on successful login', async () => {
      vi.mocked(authApi.login).mockResolvedValue({ success: true });

      const result = await useAuthStore.getState().login('correct-password');

      expect(result).toBe(true);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().error).toBeNull();
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('should set error on 401 response', async () => {
      vi.mocked(authApi.login).mockRejectedValue(
        new ApiError(401, 'INVALID_PASSWORD', '패스워드가 올바르지 않습니다.')
      );

      const result = await useAuthStore.getState().login('wrong-password');

      expect(result).toBe(false);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().error).toBe('패스워드가 올바르지 않습니다.');
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('records "no password yet" instead of a wrong-password error (RU-06.2 v2 #18)', async () => {
      // The server's password vanished (or was never set) while this login screen was open —
      // the route guard must send the user to first-run setup, not show "wrong password".
      useAuthStore.setState({ isPasswordConfigured: true });
      vi.mocked(authApi.login).mockRejectedValue(
        new ApiError(409, 'PASSWORD_NOT_CONFIGURED', 'No password has been set yet.')
      );

      const result = await useAuthStore.getState().login('anything');

      expect(result).toBe(false);
      expect(useAuthStore.getState().isPasswordConfigured).toBe(false);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().error).toBeNull();
      expect(useAuthStore.getState().isSubmitting).toBe(false);
    });

    it('should set rateLimitInfo on 429 response', async () => {
      const rateLimitDetails = { retryAfter: 30, remainingAttempts: 0 };
      vi.mocked(authApi.login).mockRejectedValue(
        new ApiError(
          429,
          'RATE_LIMIT_EXCEEDED',
          '로그인 시도 횟수를 초과했습니다.',
          rateLimitDetails
        )
      );

      const result = await useAuthStore.getState().login('any-password');

      expect(result).toBe(false);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().error).toBe('로그인 시도 횟수를 초과했습니다.');
      expect(useAuthStore.getState().rateLimitInfo).toEqual(rateLimitDetails);
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('marks the submission in flight without touching the auth-status loading flag (RU-06.2 v2 #14)', async () => {
      // Route guards swap their children for a spinner while `isLoading` is up — a login that
      // raised it unmounted the login screen mid-attempt and reset its local choices.
      let resolveLogin: (value: { success: boolean }) => void;
      vi.mocked(authApi.login).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveLogin = resolve;
          })
      );

      const loginPromise = useAuthStore.getState().login('password');

      expect(useAuthStore.getState().isSubmitting).toBe(true);
      expect(useAuthStore.getState().isLoading).toBe(false);

      resolveLogin!({ success: true });
      await loginPromise;

      expect(useAuthStore.getState().isSubmitting).toBe(false);
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('should handle unexpected errors', async () => {
      vi.mocked(authApi.login).mockRejectedValue(new Error('Network error'));

      const result = await useAuthStore.getState().login('password');

      expect(result).toBe(false);
      expect(useAuthStore.getState().error).toBe('로그인 중 오류가 발생했습니다.');
    });

    // Story 2.3 - rememberMe tests
    describe('rememberMe handling', () => {
      it('[HIGH] should pass rememberMe=true to API', async () => {
        vi.mocked(authApi.login).mockResolvedValue({ success: true });

        await useAuthStore.getState().login('password', true);

        expect(authApi.login).toHaveBeenCalledWith({
          password: 'password',
          rememberMe: true,
        });
      });

      it('[HIGH] should pass rememberMe=false to API', async () => {
        vi.mocked(authApi.login).mockResolvedValue({ success: true });

        await useAuthStore.getState().login('password', false);

        expect(authApi.login).toHaveBeenCalledWith({
          password: 'password',
          rememberMe: false,
        });
      });

      it('[MEDIUM] should default to rememberMe=true when not specified', async () => {
        vi.mocked(authApi.login).mockResolvedValue({ success: true });

        await useAuthStore.getState().login('password');

        expect(authApi.login).toHaveBeenCalledWith({
          password: 'password',
          rememberMe: true,
        });
      });
    });
  });

  describe('logout', () => {
    it('[HIGH] should call API and clear authentication state', async () => {
      // Set authenticated state
      useAuthStore.setState({ isAuthenticated: true });

      vi.mocked(authApi.logout).mockResolvedValue({ success: true, message: '로그아웃 성공' });

      await useAuthStore.getState().logout();

      expect(authApi.logout).toHaveBeenCalled();
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().error).toBeNull();
      expect(useAuthStore.getState().rateLimitInfo).toBeNull();
    });

    it('[HIGH] should clear state even on logout error', async () => {
      useAuthStore.setState({ isAuthenticated: true });

      vi.mocked(authApi.logout).mockRejectedValue(new Error('Logout failed'));

      await useAuthStore.getState().logout();

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    });
  });

  describe('checkAuth', () => {
    it('should set isAuthenticated to true when authenticated', async () => {
      vi.mocked(authApi.status).mockResolvedValue({ authenticated: true, passwordConfigured: true });

      await useAuthStore.getState().checkAuth();

      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('should set isAuthenticated to false when not authenticated', async () => {
      vi.mocked(authApi.status).mockResolvedValue({ authenticated: false, passwordConfigured: true });

      await useAuthStore.getState().checkAuth();

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('should flag server unreachable on error instead of clearing auth', async () => {
      vi.mocked(authApi.status).mockRejectedValue(new Error('Network error'));

      await useAuthStore.getState().checkAuth();

      expect(useAuthStore.getState().isServerUnreachable).toBe(true);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().isLoading).toBe(false);
    });

    it('should stay retryable after an unreachable failure', async () => {
      vi.mocked(authApi.status).mockRejectedValueOnce(new Error('Network error'));

      await useAuthStore.getState().checkAuth();
      expect(useAuthStore.getState().isServerUnreachable).toBe(true);

      // Server comes back: the failed probe must not be cached as "checked".
      vi.mocked(authApi.status).mockResolvedValue({ authenticated: true, passwordConfigured: true });

      await useAuthStore.getState().checkAuth();

      expect(authApi.status).toHaveBeenCalledTimes(2);
      expect(useAuthStore.getState().isServerUnreachable).toBe(false);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    });

    it('should not refetch once a real server answer is cached', async () => {
      vi.mocked(authApi.status).mockResolvedValue({ authenticated: true, passwordConfigured: true });

      await useAuthStore.getState().checkAuth();
      await useAuthStore.getState().checkAuth();

      expect(authApi.status).toHaveBeenCalledTimes(1);
    });
  });

  describe('clearError', () => {
    it('should clear error and rateLimitInfo', () => {
      useAuthStore.setState({
        error: 'Some error',
        rateLimitInfo: { retryAfter: 30, remainingAttempts: 0 },
      });

      useAuthStore.getState().clearError();

      expect(useAuthStore.getState().error).toBeNull();
      expect(useAuthStore.getState().rateLimitInfo).toBeNull();
    });
  });

  // A password chosen under the old, shorter minimum still signs in, flagged.
  describe('passwordBelowPolicy', () => {
    it('takes the flag from the login response', async () => {
      vi.mocked(authApi.login).mockResolvedValue({ success: true, passwordBelowPolicy: true });

      await useAuthStore.getState().login('abcd');

      expect(useAuthStore.getState().passwordBelowPolicy).toBe(true);
    });

    it('takes the flag from status only for a signed-in session', async () => {
      vi.mocked(authApi.status).mockResolvedValue({
        authenticated: true,
        passwordConfigured: true,
        passwordBelowPolicy: true,
      });
      await useAuthStore.getState().checkAuth();
      expect(useAuthStore.getState().passwordBelowPolicy).toBe(true);

      vi.mocked(authApi.status).mockResolvedValue({
        authenticated: false,
        passwordConfigured: true,
        passwordBelowPolicy: true,
      });
      await useAuthStore.getState().recheckAuth();
      expect(useAuthStore.getState().passwordBelowPolicy).toBe(false);
    });

    it('clears the flag on logout', async () => {
      useAuthStore.setState({ isAuthenticated: true, passwordBelowPolicy: true });
      vi.mocked(authApi.logout).mockResolvedValue({ success: true });

      await useAuthStore.getState().logout();

      expect(useAuthStore.getState().passwordBelowPolicy).toBe(false);
    });
  });

  describe('recheckAuth (RU-06.2 v2 #11)', () => {
    it('drops an answer that left before a login succeeded', async () => {
      // App resume fires a re-check; on a recovering network it lags behind the user's login.
      let answerStatus: (value: { authenticated: boolean; passwordConfigured: boolean }) => void;
      vi.mocked(authApi.status).mockImplementation(
        () => new Promise((resolve) => { answerStatus = resolve; }),
      );
      vi.mocked(authApi.login).mockResolvedValue({ success: true });

      const recheck = useAuthStore.getState().recheckAuth();
      await useAuthStore.getState().login('password');
      answerStatus!({ authenticated: false, passwordConfigured: true });
      await recheck;

      // The server session is valid — the stale "not signed in" must not sign the user out.
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    });

    it('still applies an answer when nothing decided the auth state meanwhile', async () => {
      useAuthStore.setState({ isAuthenticated: true });
      vi.mocked(authApi.status).mockResolvedValue({ authenticated: false, passwordConfigured: true });

      await useAuthStore.getState().recheckAuth();

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    });
  });

  describe('setupPassword', () => {
    it('sends the setup code with the new password', async () => {
      vi.mocked(authApi.setup).mockResolvedValue({ success: true });

      const result = await useAuthStore.getState().setupPassword('correct-horse-battery', 'correct-horse-battery', 'ABCD-EFGH');

      expect(result).toBe(true);
      expect(authApi.setup).toHaveBeenCalledWith({
        password: 'correct-horse-battery',
        confirmPassword: 'correct-horse-battery',
        setupCode: 'ABCD-EFGH',
      });
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
    });

    it('surfaces a throttled setup as a countdown', async () => {
      const details = { retryAfter: 60, remainingAttempts: 0 };
      vi.mocked(authApi.setup).mockRejectedValue(
        new ApiError(429, 'RATE_LIMIT_EXCEEDED', 'Too many attempts', details)
      );

      const result = await useAuthStore.getState().setupPassword('a', 'a', 'WRONG');

      expect(result).toBe(false);
      expect(useAuthStore.getState().rateLimitInfo).toEqual(details);
    });
  });
});
