/**
 * SDK Error Classes
 * Custom error classes for handling Claude Agent SDK errors
 */

import i18next from '../i18n.js';

/**
 * Error codes for SDK errors
 */
export enum SDKErrorCode {
  UNKNOWN = 'UNKNOWN',
  RATE_LIMIT_EXCEEDED = 'RATE_LIMIT_EXCEEDED',
  AUTHENTICATION_ERROR = 'AUTHENTICATION_ERROR',
  NETWORK_ERROR = 'NETWORK_ERROR',
  INVALID_REQUEST = 'INVALID_REQUEST',
  CONTEXT_OVERFLOW = 'CONTEXT_OVERFLOW',
  // Resume rejected because thinking blocks in the latest assistant turn no
  // longer match their original signatures (typically after the CLI restructures
  // a long conversation on resume). Recoverable by stripping thinking blocks.
  RESUME_THINKING_INVALID = 'RESUME_THINKING_INVALID',
  SERVICE_UNAVAILABLE = 'SERVICE_UNAVAILABLE',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  INVALID_PATH = 'INVALID_PATH',
  ABORTED = 'ABORTED',
  // RU-08 v2 #19: another program holds the Codex conversation's writer lock —
  // recoverable on this machine (end that program), never an engine problem.
  CODEX_WRITER_LOCKED = 'CODEX_WRITER_LOCKED',
}

/**
 * HTTP status codes for SDK errors
 */
export const SDK_ERROR_STATUS: Record<SDKErrorCode, number> = {
  [SDKErrorCode.UNKNOWN]: 500,
  [SDKErrorCode.RATE_LIMIT_EXCEEDED]: 429,
  [SDKErrorCode.AUTHENTICATION_ERROR]: 401,
  [SDKErrorCode.NETWORK_ERROR]: 503,
  [SDKErrorCode.INVALID_REQUEST]: 400,
  [SDKErrorCode.CONTEXT_OVERFLOW]: 400,
  [SDKErrorCode.RESUME_THINKING_INVALID]: 400,
  [SDKErrorCode.SERVICE_UNAVAILABLE]: 503,
  [SDKErrorCode.PERMISSION_DENIED]: 403,
  [SDKErrorCode.INVALID_PATH]: 400,
  [SDKErrorCode.ABORTED]: 499,
  [SDKErrorCode.CODEX_WRITER_LOCKED]: 409,
};

/**
 * Base SDK Error class
 */
export class SDKError extends Error {
  readonly code: SDKErrorCode;
  readonly statusCode: number;
  readonly retryAfter?: number;
  readonly originalError?: Error;

  constructor(
    message: string,
    code: SDKErrorCode = SDKErrorCode.UNKNOWN,
    options?: {
      retryAfter?: number;
      originalError?: Error;
    }
  ) {
    super(message);
    this.name = 'SDKError';
    this.code = code;
    this.statusCode = SDK_ERROR_STATUS[code];
    this.retryAfter = options?.retryAfter;
    this.originalError = options?.originalError;

    // Maintain proper stack trace
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, SDKError);
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      statusCode: this.statusCode,
      retryAfter: this.retryAfter,
    };
  }
}

/**
 * Rate Limit Error - thrown when API rate limits are exceeded
 */
export class RateLimitError extends SDKError {
  constructor(retryAfter: number = 60, originalError?: Error, message?: string) {
    super(
      message || 'API request limit reached. Please try again later.',
      SDKErrorCode.RATE_LIMIT_EXCEEDED,
      { retryAfter, originalError }
    );
    this.name = 'RateLimitError';
  }
}

/**
 * Authentication Error - thrown when CLI authentication fails
 */
export class AuthenticationError extends SDKError {
  constructor(originalError?: Error, message?: string) {
    super(
      message || 'Claude Code CLI authentication is required. Run "claude login".',
      SDKErrorCode.AUTHENTICATION_ERROR,
      { originalError }
    );
    this.name = 'AuthenticationError';
  }
}

/**
 * Network Error - thrown when network connectivity issues occur
 */
export class NetworkError extends SDKError {
  constructor(originalError?: Error, message?: string) {
    super(
      message || 'Network connection problem. Please check your internet connection.',
      SDKErrorCode.NETWORK_ERROR,
      { originalError }
    );
    this.name = 'NetworkError';
  }
}

/**
 * Invalid Path Error - thrown when project path is invalid
 */
export class InvalidPathError extends SDKError {
  readonly path: string;

  constructor(path: string, originalError?: Error, message?: string) {
    super(
      message || `Invalid path: ${path}`,
      SDKErrorCode.INVALID_PATH,
      { originalError }
    );
    this.name = 'InvalidPathError';
    this.path = path;
  }
}

/**
 * Service Unavailable Error - thrown when Claude service is down
 */
export class ServiceUnavailableError extends SDKError {
  constructor(originalError?: Error, message?: string) {
    super(
      message || 'Claude service is unavailable. Please try again later.',
      SDKErrorCode.SERVICE_UNAVAILABLE,
      { originalError }
    );
    this.name = 'ServiceUnavailableError';
  }
}

/**
 * Aborted Error - thrown when operation is cancelled
 */
export class AbortedError extends SDKError {
  constructor(originalError?: Error, message?: string) {
    super(
      message || 'Operation cancelled.',
      SDKErrorCode.ABORTED,
      { originalError }
    );
    this.name = 'AbortedError';
  }
}

/**
 * Parse SDK error and return appropriate error class
 * @param lang - optional language code for translated error messages
 */
export function parseSDKError(error: unknown, lang?: string): SDKError {
  if (error instanceof SDKError) {
    return error;
  }

  const t = lang ? i18next.getFixedT(lang) : null;

  if (error instanceof Error) {
    const message = error.message.toLowerCase();

    // Check for rate limit errors
    if (message.includes('rate limit') || message.includes('too many requests')) {
      const retryMatch = message.match(/retry.+?(\d+)/i);
      const retryAfter = retryMatch ? parseInt(retryMatch[1], 10) : 60;
      return new RateLimitError(retryAfter, error, t?.('error.rateLimit'));
    }

    // Check for authentication errors
    if (
      message.includes('authentication') ||
      message.includes('unauthorized') ||
      message.includes('login')
    ) {
      return new AuthenticationError(error, t?.('error.authRequired'));
    }

    // Check for network errors
    if (
      message.includes('network') ||
      message.includes('econnrefused') ||
      message.includes('etimedout') ||
      message.includes('enotfound')
    ) {
      return new NetworkError(error, t?.('error.networkError'));
    }

    // Check for abort errors
    if (message.includes('abort') || error.name === 'AbortError') {
      return new AbortedError(error, t?.('error.aborted'));
    }

    // Check for resume-time thinking-block signature rejection.
    // The API rejects a resumed conversation whose latest assistant turn carries
    // thinking blocks that no longer match their original signatures, e.g. after
    // the CLI compacts/restructures a long conversation on resume. The message is:
    // "`thinking` or `redacted_thinking` blocks in the latest assistant message
    //  cannot be modified. These blocks must remain as they were..."
    if (
      message.includes('thinking') &&
      (message.includes('cannot be modified') || message.includes('must remain as they were'))
    ) {
      return new SDKError(error.message, SDKErrorCode.RESUME_THINKING_INVALID, {
        originalError: error,
      });
    }

    // Check for context overflow / token limit errors
    if (
      message.includes('context window') ||
      message.includes('context length') ||
      message.includes('token limit') ||
      message.includes('too many tokens') ||
      message.includes('max_tokens')
    ) {
      return new SDKError(error.message, SDKErrorCode.CONTEXT_OVERFLOW, {
        originalError: error,
      });
    }

    // Check for service unavailable
    if (message.includes('service unavailable') || message.includes('503')) {
      return new ServiceUnavailableError(error, t?.('error.serviceUnavailable'));
    }

    // Default to generic SDK error
    return new SDKError(error.message, SDKErrorCode.UNKNOWN, {
      originalError: error,
    });
  }

  // Handle non-Error objects
  return new SDKError(
    String(error),
    SDKErrorCode.UNKNOWN
  );
}
