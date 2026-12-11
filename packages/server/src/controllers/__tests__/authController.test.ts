/**
 * Auth Controller Tests
 * [Source: Story 2.2 - Task 10, Story 2.3 - Task 9]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response } from 'express';

// Create hoisted mocks (must be hoisted to be available in vi.mock)
const { mockVerifyPassword, mockIsPasswordConfigured, mockSetPassword, mockResetPassword, secretVersion } = vi.hoisted(() => ({
  secretVersion: { value: 1 },
  mockVerifyPassword: vi.fn(),
  mockIsPasswordConfigured: vi.fn().mockReturnValue(true),
  mockSetPassword: vi.fn().mockResolvedValue(undefined),
  mockResetPassword: vi.fn().mockResolvedValue({ requireRestart: true }),
}));

// Mock dependencies
vi.mock('../../services/authConfigService', () => ({
  getCurrentSecretVersion: () => secretVersion.value,
  AuthConfigService: vi.fn().mockImplementation(() => ({
    verifyPassword: mockVerifyPassword,
    isPasswordConfigured: mockIsPasswordConfigured,
    setPassword: mockSetPassword,
    resetPassword: mockResetPassword,
  })),
}));

vi.mock('../../services/rateLimiter', () => ({
  rateLimiter: {
    canAttempt: vi.fn(),
    recordAttempt: vi.fn(),
    recordFailure: vi.fn(),
    reset: vi.fn(),
  },
}));

import { rateLimiter } from '../../services/rateLimiter';
import {
  consumeSetupCode,
  ensureSetupCode,
  finishSetup,
  resetSetupCodeForTests,
} from '../../services/setupCodeService';
import { authController } from '../authController';

/** Long enough for the current minimum — short ones trip passwordBelowPolicy. */
const GOOD_PASSWORD = 'correct-horse-battery';

// Session constants (from session.ts)
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

describe('authController', () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;

  beforeEach(() => {
    mockReq = {
      body: {},
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' } as Request['socket'],
      session: {},
      sessionOptions: { maxAge: THIRTY_DAYS_MS },
      t: vi.fn((key: string) => key),
      language: 'en',
    };

    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    // Reset mocks
    vi.clearAllMocks();

    // Setup default mock behavior
    vi.mocked(rateLimiter.canAttempt).mockReturnValue({ allowed: true });
    mockIsPasswordConfigured.mockReturnValue(true);
    mockSetPassword.mockResolvedValue(undefined);
    mockResetPassword.mockResolvedValue({ requireRestart: true });
    secretVersion.value = 1;
    resetSetupCodeForTests();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('login', () => {
    it('should return 200 on successful login with correct password', async () => {
      mockReq.body = { password: GOOD_PASSWORD };
      mockVerifyPassword.mockResolvedValue(true);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: 'auth.login.success',
      });
      expect(rateLimiter.reset).toHaveBeenCalledWith('loopback');
      expect(mockReq.session?.authenticated).toBe(true);
    });

    it('should return 401 on failed login with wrong password', async () => {
      mockReq.body = { password: 'wrong-password' };
      mockVerifyPassword.mockResolvedValue(false);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'INVALID_PASSWORD',
          message: 'auth.login.invalidPassword',
        },
      });
      // The attempt is now reserved BEFORE the async verify (parallel-burst
      // fix) — recordAttempt replaces the post-verify recordFailure.
      expect(rateLimiter.recordAttempt).toHaveBeenCalledWith('loopback');
    });

    it('answers "not configured" without spending a throttle attempt when no password is set (RU-06.2 v2 #18)', async () => {
      // Nothing to guess and setup is the way in: a "wrong password" answer that counted the
      // attempt sent the user in circles and used up the slot the setup code shares.
      mockIsPasswordConfigured.mockReturnValue(false);
      mockReq.body = { password: 'anything-typed' };

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'PASSWORD_NOT_CONFIGURED',
          message: 'auth.login.passwordNotConfigured',
        },
      });
      expect(rateLimiter.recordAttempt).not.toHaveBeenCalled();
      expect(mockVerifyPassword).not.toHaveBeenCalled();
      expect(mockReq.session?.authenticated).not.toBe(true);
    });

    it('has a setup code ready when it sends the client to setup (RU-06.2 v2 #18)', async () => {
      // The client goes to the setup step on this answer without a status read — a password
      // that vanished while the server ran must still find a setup code to set a new one with.
      // A pinned code makes "is there a code" observable without creating one by asking.
      vi.stubEnv('HAMMOC_SETUP_CODE', 'PINN-ED42');
      mockIsPasswordConfigured.mockReturnValue(false);
      mockReq.body = { password: 'anything-typed' };

      await authController.login(mockReq as Request, mockRes as Response);

      expect(consumeSetupCode('PINN-ED42')).toBe(true);
      finishSetup(false);
      vi.unstubAllEnvs();
    });

    it('refuses the old password when a password change lands during the compare (RU-06.1 v2 #4)', async () => {
      // The compare verified the OLD password; stamping the version current after it would
      // have issued a session that survives the very change meant to lock that password out.
      mockReq.body = { password: GOOD_PASSWORD };
      mockVerifyPassword.mockImplementation(async () => {
        secretVersion.value = 2; // POST /api/auth/change-password completed meanwhile
        return true;
      });

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockReq.session?.authenticated).not.toBe(true);
      expect(rateLimiter.reset).not.toHaveBeenCalled();
    });

    it('stamps the session with the version the password was checked against', async () => {
      secretVersion.value = 7;
      mockReq.body = { password: GOOD_PASSWORD };
      mockVerifyPassword.mockResolvedValue(true);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockReq.session?.secretVersion).toBe(7);
    });

    it('should return 429 when rate limited', async () => {
      mockReq.body = { password: 'any-password' };
      vi.mocked(rateLimiter.canAttempt).mockReturnValue({
        allowed: false,
        retryAfter: 25,
      });

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(429);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'auth.login.rateLimitExceeded',
          details: {
            retryAfter: 25,
            remainingAttempts: 0,
          },
        },
      });
    });

    it('should return 400 on empty password', async () => {
      mockReq.body = { password: '' };

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'auth.validation.passwordRequired',
        },
      });
    });

    it('should return 400 when password is missing', async () => {
      mockReq.body = {};

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.any(String),
        },
      });
    });

    // Story 2.3 - rememberMe tests
    describe('rememberMe handling', () => {
      it('[HIGH] should keep 30-day cookie when rememberMe=true', async () => {
        mockReq.body = { password: GOOD_PASSWORD, rememberMe: true };
        mockVerifyPassword.mockResolvedValue(true);

        await authController.login(mockReq as Request, mockRes as Response);

        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'auth.login.success',
        });
        expect(mockReq.session?.authenticated).toBe(true);
        expect(mockReq.session?.rememberMe).toBe(true);
        // maxAge should remain unchanged (middleware default of 30 days)
        expect(mockReq.sessionOptions?.maxAge).toBe(THIRTY_DAYS_MS);
      });

      it('[HIGH] should set session cookie when rememberMe=false (maxAge=undefined)', async () => {
        mockReq.body = { password: GOOD_PASSWORD, rememberMe: false };
        mockVerifyPassword.mockResolvedValue(true);

        await authController.login(mockReq as Request, mockRes as Response);

        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'auth.login.success',
        });
        expect(mockReq.session?.authenticated).toBe(true);
        expect(mockReq.session?.rememberMe).toBe(false);
        // maxAge should be undefined for session cookie
        expect(mockReq.sessionOptions?.maxAge).toBeUndefined();
      });

      it('[MEDIUM] should default to rememberMe=true when not specified', async () => {
        mockReq.body = { password: GOOD_PASSWORD };
        mockVerifyPassword.mockResolvedValue(true);

        await authController.login(mockReq as Request, mockRes as Response);

        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'auth.login.success',
        });
        expect(mockReq.session?.authenticated).toBe(true);
        expect(mockReq.session?.rememberMe).toBe(true);
        // maxAge should remain unchanged (default true)
        expect(mockReq.sessionOptions?.maxAge).toBe(THIRTY_DAYS_MS);
      });
    });
  });

  describe('login throttle key', () => {
    it('keys on the socket peer — a forged X-Forwarded-For does not pick a fresh bucket', async () => {
      mockReq.body = { password: 'wrong-password' };
      mockReq.headers = { 'x-forwarded-for': '203.0.113.77' };
      mockReq.socket = { remoteAddress: '198.51.100.9' } as Request['socket'];
      mockVerifyPassword.mockResolvedValue(false);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(rateLimiter.canAttempt).toHaveBeenCalledWith('198.51.100.9');
      expect(rateLimiter.recordAttempt).toHaveBeenCalledWith('198.51.100.9');
    });
  });

  describe('password below the current minimum', () => {
    it('signs in with a short legacy password but flags the session', async () => {
      mockReq.body = { password: 'abcd' };
      mockVerifyPassword.mockResolvedValue(true);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: 'auth.login.success',
        passwordBelowPolicy: true,
      });
      expect(mockReq.session?.passwordBelowPolicy).toBe(true);
    });

    it('clears the flag when signing in with a long password', async () => {
      mockReq.session = { passwordBelowPolicy: true };
      mockReq.body = { password: GOOD_PASSWORD };
      mockVerifyPassword.mockResolvedValue(true);

      await authController.login(mockReq as Request, mockRes as Response);

      expect(mockReq.session?.passwordBelowPolicy).toBeUndefined();
    });

    it('status reports the flag only for a signed-in session', () => {
      mockReq.session = { authenticated: true, secretVersion: 1, passwordBelowPolicy: true };
      authController.status(mockReq as Request, mockRes as Response);
      expect(mockRes.json).toHaveBeenCalledWith({
        authenticated: true,
        passwordConfigured: true,
        passwordBelowPolicy: true,
      });

      vi.mocked(mockRes.json!).mockClear();
      mockReq.session = { authenticated: false, passwordBelowPolicy: true };
      authController.status(mockReq as Request, mockRes as Response);
      expect(mockRes.json).toHaveBeenCalledWith({ authenticated: false, passwordConfigured: true });
    });
  });

  describe('setup (first password)', () => {
    beforeEach(() => {
      mockIsPasswordConfigured.mockReturnValue(false);
    });

    it('requires the setup code', async () => {
      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD };

      await authController.setup(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code: 'VALIDATION_ERROR', message: 'auth.setup.codeRequired' },
      });
      expect(mockSetPassword).not.toHaveBeenCalled();
    });

    it('rejects a wrong setup code and counts the attempt', async () => {
      ensureSetupCode({ quiet: true });
      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD, setupCode: 'WRONG-CODE' };

      await authController.setup(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: { code: 'SETUP_CODE_INVALID', message: 'auth.setup.codeInvalid' },
      });
      expect(rateLimiter.recordAttempt).toHaveBeenCalledWith('loopback');
      expect(mockSetPassword).not.toHaveBeenCalled();
    });

    it('sets the password and signs in with the right code — once', async () => {
      const { code } = ensureSetupCode({ quiet: true });
      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD, setupCode: code.toLowerCase() };

      await authController.setup(mockReq as Request, mockRes as Response);

      expect(mockSetPassword).toHaveBeenCalledWith(GOOD_PASSWORD);
      expect(mockReq.session?.authenticated).toBe(true);
      expect(rateLimiter.reset).toHaveBeenCalledWith('loopback');

      // The code is spent: a second request with it is refused
      vi.mocked(mockRes.status!).mockClear();
      mockReq.session = {};
      await authController.setup(mockReq as Request, mockRes as Response);
      expect(mockRes.status).toHaveBeenCalledWith(403);
    });

    it('refuses a second setup with a pinned code even if a status read lands mid-setup (RU-06.1 v2 #12)', async () => {
      const ORIG = process.env.HAMMOC_SETUP_CODE;
      process.env.HAMMOC_SETUP_CODE = 'PINNED-SETUP';
      try {
        ensureSetupCode({ quiet: true });
        let finishHash!: () => void;
        mockSetPassword.mockImplementationOnce(() => new Promise<void>((resolve) => { finishHash = resolve; }));
        mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD, setupCode: 'PINNED-SETUP' };
        const first = authController.setup(mockReq as Request, mockRes as Response);

        // The public status poll re-arms a missing code for the "start over" path.
        const statusReq = { ...mockReq, session: {} } as Request;
        authController.status(statusReq, { json: vi.fn() } as unknown as Response);

        const secondRes = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
        const secondReq = { ...mockReq, session: {} } as Request;
        await authController.setup(secondReq, secondRes as unknown as Response);
        expect(secondRes.status).toHaveBeenCalledWith(403);

        finishHash();
        await first;
        expect(mockSetPassword).toHaveBeenCalledTimes(1);
      } finally {
        if (ORIG === undefined) delete process.env.HAMMOC_SETUP_CODE;
        else process.env.HAMMOC_SETUP_CODE = ORIG;
      }
    });

    it('a mismatched confirmation does not spend the code', async () => {
      const { code } = ensureSetupCode({ quiet: true });
      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: 'something-else-long', setupCode: code };

      await authController.setup(mockReq as Request, mockRes as Response);
      expect(mockRes.status).toHaveBeenCalledWith(400);

      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD, setupCode: code };
      await authController.setup(mockReq as Request, mockRes as Response);
      expect(mockSetPassword).toHaveBeenCalledWith(GOOD_PASSWORD);
    });

    it('is throttled like a login', async () => {
      vi.mocked(rateLimiter.canAttempt).mockReturnValue({ allowed: false, retryAfter: 60 });
      mockReq.body = { password: GOOD_PASSWORD, confirmPassword: GOOD_PASSWORD, setupCode: 'ANY' };

      await authController.setup(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(429);
      expect(mockSetPassword).not.toHaveBeenCalled();
    });
  });

  describe('changePassword', () => {
    const body = { currentPassword: 'current-password', newPassword: GOOD_PASSWORD, confirmNewPassword: GOOD_PASSWORD };

    it('throttles the current-password check', async () => {
      vi.mocked(rateLimiter.canAttempt).mockReturnValue({ allowed: false, retryAfter: 30 });
      mockReq.body = body;

      await authController.changePassword(mockReq as Request, mockRes as Response);

      expect(mockRes.status).toHaveBeenCalledWith(429);
      expect(mockVerifyPassword).not.toHaveBeenCalled();
    });

    it('counts a wrong current password', async () => {
      mockReq.body = body;
      mockVerifyPassword.mockResolvedValue(false);

      await authController.changePassword(mockReq as Request, mockRes as Response);

      expect(rateLimiter.recordAttempt).toHaveBeenCalledWith('loopback');
      expect(mockRes.status).toHaveBeenCalledWith(401);
      expect(mockResetPassword).not.toHaveBeenCalled();
    });

    it('changes the password and ends this session', async () => {
      mockReq.session = { authenticated: true, secretVersion: 1 };
      mockReq.body = body;
      mockVerifyPassword.mockResolvedValue(true);

      await authController.changePassword(mockReq as Request, mockRes as Response);

      expect(rateLimiter.reset).toHaveBeenCalledWith('loopback');
      expect(mockResetPassword).toHaveBeenCalledWith(GOOD_PASSWORD);
      expect(mockReq.session).toBeNull();
    });
  });

  describe('status', () => {
    it('should return authenticated: true when session is authenticated', () => {
      // The session middleware has already dropped stale-version sessions.
      mockReq.session = { authenticated: true, secretVersion: 1 };

      authController.status(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ authenticated: true, passwordConfigured: true });
    });

    it('should return authenticated: false when session is not authenticated', () => {
      mockReq.session = { authenticated: false };

      authController.status(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ authenticated: false, passwordConfigured: true });
    });

    it('should return authenticated: false when session is null', () => {
      mockReq.session = null;

      authController.status(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({ authenticated: false, passwordConfigured: true });
    });
  });

  describe('logout', () => {
    it('[HIGH] should set session to null for cookie deletion', () => {
      mockReq.session = { authenticated: true, rememberMe: true };

      authController.logout(mockReq as Request, mockRes as Response);

      // cookie-session: setting to null deletes the cookie
      expect(mockReq.session).toBeNull();
    });

    it('[HIGH] should return success response with message', () => {
      mockReq.session = { authenticated: true };

      authController.logout(mockReq as Request, mockRes as Response);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        message: 'auth.logout.success',
      });
    });
  });
});
