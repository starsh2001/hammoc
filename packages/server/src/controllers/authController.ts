/**
 * Auth Controller
 * Handles login and session status endpoints
 * [Source: Story 2.2 - Task 3, Story 2.3 - Task 3]
 */

import { Request, Response } from 'express';
import { z } from 'zod';
import {
  LOGIN_ERRORS,
  RateLimitErrorResponse,
  LogoutResponse,
  AUTH_ERROR_CODES,
  AuthConfigError,
  MIN_PASSWORD_LENGTH,
} from '@hammoc/shared';
import { AuthConfigService, getCurrentSecretVersion } from '../services/authConfigService.js';
import { rateLimiter } from '../services/rateLimiter.js';
import { consumeSetupCode, ensureSetupCode, finishSetup } from '../services/setupCodeService.js';
import { clientThrottleKey } from '../utils/networkUtils.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('auth');

const loginSchema = z.object({
  password: z.string().min(1),
  rememberMe: z.boolean().optional().default(true),
});

const setupSchema = z.object({
  password: z.string().min(MIN_PASSWORD_LENGTH),
  confirmPassword: z.string().min(1),
  setupCode: z.string().min(1),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH),
  confirmNewPassword: z.string().min(1),
});

const authConfigService = new AuthConfigService();

/**
 * 429 for a throttled client. Every password check — login, first setup (its
 * code), change-password (the current password) — shares one limiter, so no
 * endpoint is an unthrottled side door for guessing.
 */
function sendRateLimited(req: Request, res: Response, retryAfter: number | undefined): void {
  res.status(429).json({
    error: {
      code: LOGIN_ERRORS.RATE_LIMIT_EXCEEDED.code,
      message: req.t!('auth.login.rateLimitExceeded'),
      details: {
        retryAfter: retryAfter ?? 0,
        remainingAttempts: 0,
      },
    },
  } satisfies RateLimitErrorResponse);
}

export const authController = {
  /**
   * POST /api/auth/login
   * Authenticate user with password
   */
  async login(req: Request, res: Response): Promise<void> {
    try {
    // Same client-IP judgment as every other check: proxy headers count only
    // from a trusted proxy on this machine, so a direct caller cannot pick a
    // fresh "address" per attempt by forging X-Forwarded-For.
    const key = clientThrottleKey(req);

    // No password yet: there is nothing to guess, and the way in is first-run setup. Answering
    // "invalid password" here (and counting the attempt) told the user they typed it wrong and
    // spent the throttle slot the setup code shares — five tries locked onboarding out too.
    // Whether a password is set is already public (GET /api/auth/status).
    if (!authConfigService.isPasswordConfigured()) {
      // The client goes straight to setup on this answer — make sure a setup code exists and
      // is logged, as status() does, for a password that vanished while the server runs.
      ensureSetupCode();
      res.status(409).json({
        error: {
          code: LOGIN_ERRORS.PASSWORD_NOT_CONFIGURED.code,
          message: req.t!('auth.login.passwordNotConfigured'),
        },
      });
      return;
    }

    // Check rate limit
    const rateLimitResult = rateLimiter.canAttempt(key);
    if (!rateLimitResult.allowed) {
      sendRateLimited(req, res, rateLimitResult.retryAfter);
      return;
    }

    // Validate request body
    const validation = loginSchema.safeParse(req.body);
    if (!validation.success) {
      const field = validation.error.issues[0]?.path[0];
      const message = field === 'password'
        ? req.t!('auth.validation.passwordRequired')
        : req.t!('auth.validation.invalidRequest');
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message,
        },
      });
      return;
    }

    const { password, rememberMe } = validation.data;

    // Reserve the attempt BEFORE the async bcrypt compare. recordFailure-after-
    // verify left a window: a burst of parallel requests all passed canAttempt
    // before the first failure landed, turning the 5-attempt cap into a mere
    // concurrency limit. Counting the attempt synchronously closes it; a
    // successful login resets the count below.
    rateLimiter.recordAttempt(key);

    // Verify password. The version is read together with the config the check
    // reads (both synchronously, before the compare's first await) and is the
    // one the session is stamped with: a password change landing during the
    // compare moves the version, and a session stamped with the NEW version
    // after verifying the OLD password would walk straight past that change's
    // revocation. The old password is no longer the password — refuse it.
    const versionAtCheck = getCurrentSecretVersion();
    const isValid = await authConfigService.verifyPassword(password)
      && getCurrentSecretVersion() === versionAtCheck;

    if (!isValid) {
      res.status(401).json({
        error: {
          code: LOGIN_ERRORS.INVALID_PASSWORD.code,
          message: req.t!('auth.login.invalidPassword'),
        },
      });
      return;
    }

    // Reset rate limiter on successful login
    rateLimiter.reset(key);

    // A password chosen under an older, shorter minimum still signs in; the
    // client is told so it can ask for a change.
    const passwordBelowPolicy = password.length < MIN_PASSWORD_LENGTH;

    // Set session cookie. A fresh session object, not edits to the incoming
    // one: the browser may still carry a cookie from before a password change,
    // which the session middleware has already dropped (req.session is null).
    req.session = {
      authenticated: true,
      rememberMe,
      // Stamped version — the session middleware drops sessions whose version
      // trails the current one (password change bumps it).
      secretVersion: versionAtCheck,
      ...(passwordBelowPolicy ? { passwordBelowPolicy: true } : {}),
    };

    // cookie-session dynamic maxAge (per-request override)
    // @see https://github.com/expressjs/cookie-session#per-request-options
    if (!rememberMe) {
      // Session cookie (expires on browser close)
      // IMPORTANT: maxAge=undefined → session cookie
      //            maxAge=0 → immediate expiration (deletes cookie) - DO NOT USE!
      req.sessionOptions.maxAge = undefined;
    }
    // rememberMe=true: keep middleware default (30 days)

    res.json({
      success: true,
      message: req.t!('auth.login.success'),
      ...(passwordBelowPolicy ? { passwordBelowPolicy: true } : {}),
    });
    } catch (err) {
      log.error('Login handler error:', err);
      res.status(500).json({
        error: {
          code: 'LOGIN_ERROR',
          message: req.t!('auth.login.serverError'),
        },
      });
    }
  },

  /**
   * GET /api/auth/status
   * Check if user is authenticated and if password is configured
   */
  status(req: Request, res: Response): void {
    // The session middleware already dropped stale-version sessions, so this
    // agrees with what API calls and the WebSocket handshake will get.
    const authenticated = req.session?.authenticated === true;
    const passwordConfigured = authConfigService.isPasswordConfigured();
    if (!passwordConfigured) {
      // A password can vanish while the server runs (config.json deleted to
      // start over) — make sure a setup code exists and is logged for it.
      ensureSetupCode();
    }
    res.json({
      authenticated,
      passwordConfigured,
      ...(authenticated && req.session?.passwordBelowPolicy === true ? { passwordBelowPolicy: true } : {}),
    });
  },

  /**
   * POST /api/auth/setup
   * Initial password setup (only works when no password is configured)
   */
  async setup(req: Request, res: Response): Promise<void> {
    try {
      if (authConfigService.isPasswordConfigured()) {
        res.status(403).json({
          error: {
            code: 'ALREADY_CONFIGURED',
            message: req.t!('auth.password.alreadySet'),
          },
        });
        return;
      }

      // The setup code is guessable only by trying — throttle it like a password.
      const key = clientThrottleKey(req);
      const rateLimitResult = rateLimiter.canAttempt(key);
      if (!rateLimitResult.allowed) {
        sendRateLimited(req, res, rateLimitResult.retryAfter);
        return;
      }

      const validation = setupSchema.safeParse(req.body);
      if (!validation.success) {
        const field = validation.error.issues[0]?.path[0];
        let message: string;
        if (field === 'password') {
          message = req.t!('auth.validation.passwordMinLength', { value: MIN_PASSWORD_LENGTH });
        } else if (field === 'confirmPassword') {
          message = req.t!('auth.validation.passwordConfirmRequired');
        } else if (field === 'setupCode') {
          message = req.t!('auth.setup.codeRequired');
        } else {
          message = req.t!('auth.validation.invalidRequest');
        }
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message,
          },
        });
        return;
      }

      const { password, confirmPassword, setupCode } = validation.data;

      if (password !== confirmPassword) {
        res.status(400).json({
          error: {
            code: 'PASSWORD_MISMATCH',
            message: req.t!('auth.password.mismatch'),
          },
        });
        return;
      }

      // Checked and reserved synchronously, before the async hash — two
      // parallel requests with the right code cannot both set a password.
      rateLimiter.recordAttempt(key);
      if (!consumeSetupCode(setupCode)) {
        res.status(403).json({
          error: {
            code: 'SETUP_CODE_INVALID',
            message: req.t!('auth.setup.codeInvalid'),
          },
        });
        return;
      }

      try {
        await authConfigService.setPassword(password);
      } catch (err) {
        // No password was saved — release the code so setup can be retried
        // without restarting the server.
        finishSetup(false);
        throw err;
      }
      finishSetup(true);
      rateLimiter.reset(key);

      // Auto-login after setup — a fresh session object, as in login
      req.session = {
        authenticated: true,
        rememberMe: true,
        secretVersion: getCurrentSecretVersion(),
      };

      res.json({ success: true, message: req.t!('auth.password.setSuccess') });
    } catch (err) {
      if (err instanceof AuthConfigError) {
        res.status(400).json({
          error: { code: err.code, message: err.message },
        });
        return;
      }
      log.error('Setup handler error:', err);
      res.status(500).json({
        error: {
          code: 'SETUP_ERROR',
          message: req.t!('auth.password.setError'),
        },
      });
    }
  },

  /**
   * POST /api/auth/change-password
   * Change password (requires current password verification)
   */
  async changePassword(req: Request, res: Response): Promise<void> {
    try {
      const validation = changePasswordSchema.safeParse(req.body);
      if (!validation.success) {
        const field = validation.error.issues[0]?.path[0];
        let message: string;
        if (field === 'currentPassword') {
          message = req.t!('auth.validation.passwordRequired');
        } else if (field === 'newPassword') {
          message = req.t!('auth.validation.passwordMinLength', { value: MIN_PASSWORD_LENGTH });
        } else if (field === 'confirmNewPassword') {
          message = req.t!('auth.validation.passwordConfirmRequired');
        } else {
          message = req.t!('auth.validation.invalidRequest');
        }
        res.status(400).json({ error: { code: 'VALIDATION_ERROR', message } });
        return;
      }

      const { currentPassword, newPassword, confirmNewPassword } = validation.data;

      if (newPassword !== confirmNewPassword) {
        res.status(400).json({
          error: { code: 'PASSWORD_MISMATCH', message: req.t!('auth.password.mismatch') },
        });
        return;
      }

      // Verifying the current password is a password check like login — it
      // shares the limiter, or a stolen session could guess the password here.
      const key = clientThrottleKey(req);
      const rateLimitResult = rateLimiter.canAttempt(key);
      if (!rateLimitResult.allowed) {
        sendRateLimited(req, res, rateLimitResult.retryAfter);
        return;
      }
      rateLimiter.recordAttempt(key);

      // Verify current password
      const isValid = await authConfigService.verifyPassword(currentPassword);
      if (!isValid) {
        res.status(401).json({
          error: { code: 'INVALID_PASSWORD', message: req.t!('auth.login.invalidPassword') },
        });
        return;
      }
      rateLimiter.reset(key);

      // Bumps the secret version: every other session — other devices, stolen
      // cookies — is refused from the next request, and their open WebSocket
      // connections are dropped (see the listener in handlers/websocket.ts).
      await authConfigService.resetPassword(newPassword);

      // Clear current session so user must re-login with new password
      req.session = null;

      res.json({ success: true, message: req.t!('auth.password.changeSuccess') });
    } catch (err) {
      if (err instanceof AuthConfigError) {
        res.status(400).json({ error: { code: err.code, message: err.message } });
        return;
      }
      log.error('Change password handler error:', err);
      res.status(500).json({
        error: { code: 'CHANGE_PASSWORD_ERROR', message: req.t!('auth.password.changeError') },
      });
    }
  },

  /**
   * POST /api/auth/logout
   * Logout user and clear session cookie
   * [Source: Story 2.4 - Task 1]
   */
  logout(req: Request, res: Response): void {
    try {
      // cookie-session: setting to null deletes the cookie
      req.session = null;

      const response: LogoutResponse = {
        success: true,
        message: req.t!('auth.logout.success'),
      };
      res.json(response);
    } catch {
      res.status(500).json({
        error: {
          code: AUTH_ERROR_CODES.LOGOUT_FAILED,
          message: req.t!('auth.logout.error'),
        },
      });
    }
  },
};
