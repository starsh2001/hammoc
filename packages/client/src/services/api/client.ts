/**
 * API Client - REST API 통신을 위한 HTTP 클라이언트
 * [Source: docs/architecture/10-frontend-architecture.md - HTTP Client Layer]
 * [Source: Story 2.2 - Task 6]
 * [Extended: Story 3.6 - Task 4: AbortController support]
 * [Extended: Epic 22 - Accept-Language header from i18next]
 */

import { AUTH_ERROR_CODES } from '@hammoc/shared';
import i18n from '../../i18n';
import { joinServerSentence } from '../../utils/koreanParticleJoin';
import { socketIdHeader } from './socketHeader';

// Global 401 handler — registered by authStore on app init. Fires when any
// authenticated request returns 401 (session expired/invalidated). Auth-state
// paths like /auth/status are exempt because they return 200 with
// { authenticated: false } rather than 401.
type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

const AUTH_STATE_PATHS = new Set([
  '/auth/status',
  '/auth/login',
  '/auth/logout',
  '/auth/setup',
]);

/**
 * A 401 means the session is gone — except when the server is rejecting a
 * credential the user just typed (INVALID_PASSWORD, e.g. a mistyped current
 * password on change-password), which leaves the session intact.
 */
function notifyIfSessionLost(status: number, path: string, errorCode: unknown): void {
  if (status !== 401 || AUTH_STATE_PATHS.has(path) || !unauthorizedHandler) return;
  if (errorCode === AUTH_ERROR_CODES.INVALID_PASSWORD) return;
  unauthorizedHandler();
}

/** Message for an error response without a JSON error body (proxy 502, HTML error page). */
export function requestFailedMessage(status: number, statusText: string, url?: string): string {
  const message = i18n.t('common:error.requestFailed', { status, statusText });
  return url ? `${message} - ${url}` : message;
}

/**
 * Extract a filename from a Content-Disposition header, preferring the RFC 5987
 * `filename*=UTF-8''…` form (so non-ASCII names survive) over the plain
 * `filename="…"` fallback.
 */
export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const star = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      /* malformed encoding — fall through to plain filename */
    }
  }
  const quoted = header.match(/filename="([^"]+)"/i);
  if (quoted) return quoted[1];
  return null;
}

/**
 * The server words its error in the request's language (Accept-Language). A Korean
 * sentence gets the same bracket-particle joining as the client's own translations
 * (RU-13.2 v2 verify22 #29) — this is where every REST error sentence enters (socket
 * sentences are joined where they are shown: useStreaming toasts, MessageArea cards).
 */
function serverSentence(message: string): string {
  return joinServerSentence(message, i18n.language);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ApiClientOptions {
  baseURL: string;
}

class ApiClient {
  private baseURL: string;

  constructor(options: ApiClientOptions) {
    this.baseURL = options.baseURL;
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseURL}${path}`, {
      ...options,
      credentials: 'include', // cookie 전송을 위해 필수
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': i18n.language || 'en',
        // A change names the screen that made it: the server keeps the file watcher's
        // echo of the write from this screen only (SR-C v2 #3).
        ...(options.method && options.method !== 'GET' ? socketIdHeader() : {}),
        ...options.headers,
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => null);
      notifyIfSessionLost(response.status, path, errorData?.error?.code);
      if (errorData?.error?.message) {
        throw new ApiError(
          response.status,
          errorData.error.code || 'UNKNOWN_ERROR',
          serverSentence(errorData.error.message),
          errorData.error.details
        );
      }
      // Non-JSON error response (e.g. proxy 502, HTML error page)
      throw new ApiError(
        response.status,
        'UNKNOWN_ERROR',
        requestFailedMessage(response.status, response.statusText, `${this.baseURL}${path}`),
      );
    }

    // 204 No Content (or Content-Length: 0): body is empty — skip JSON parse.
    // Callers of api.delete<void> / api.post<void> rely on this path.
    if (response.status === 204 || response.headers.get('content-length') === '0') {
      return undefined as T;
    }

    return response.json();
  }

  async get<T>(path: string, options?: { signal?: AbortSignal }): Promise<T> {
    return this.request<T>(path, { method: 'GET', signal: options?.signal });
  }

  async post<T>(path: string, data?: unknown, options?: { signal?: AbortSignal; keepalive?: boolean }): Promise<T> {
    return this.request<T>(path, {
      method: 'POST',
      body: data ? JSON.stringify(data) : undefined,
      signal: options?.signal,
      keepalive: options?.keepalive,
    });
  }

  async put<T>(path: string, data?: unknown, options?: { headers?: Record<string, string>; keepalive?: boolean }): Promise<T> {
    return this.request<T>(path, {
      method: 'PUT',
      body: data ? JSON.stringify(data) : undefined,
      headers: options?.headers,
      ...(options?.keepalive ? { keepalive: true } : {}),
    });
  }

  async patch<T>(path: string, data?: unknown, options?: { headers?: Record<string, string>; keepalive?: boolean }): Promise<T> {
    return this.request<T>(path, {
      method: 'PATCH',
      body: data ? JSON.stringify(data) : undefined,
      headers: options?.headers,
      ...(options?.keepalive ? { keepalive: true } : {}),
    });
  }

  async delete<T>(path: string, data?: unknown): Promise<T> {
    return this.request<T>(path, {
      method: 'DELETE',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  /**
   * Fetch a binary/text file for download. Returns the Blob plus the filename
   * parsed from the Content-Disposition header (null if absent). Uses the same
   * cookie auth + Accept-Language as request(), but does not JSON-parse.
   */
  async download(path: string): Promise<{ blob: Blob; filename: string | null }> {
    const response = await fetch(`${this.baseURL}${path}`, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'Accept-Language': i18n.language || 'en',
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => null);
      notifyIfSessionLost(response.status, path, errorData?.error?.code);
      throw new ApiError(
        response.status,
        errorData?.error?.code || 'UNKNOWN_ERROR',
        errorData?.error?.message || requestFailedMessage(response.status, response.statusText),
        errorData?.error?.details,
      );
    }

    const blob = await response.blob();
    const filename = parseContentDispositionFilename(response.headers.get('Content-Disposition'));
    return { blob, filename };
  }

  /**
   * Upload a file using FormData (multipart/form-data).
   * Does NOT set Content-Type — browser auto-sets multipart boundary.
   */
  async upload<T>(path: string, formData: FormData): Promise<T> {
    const response = await fetch(`${this.baseURL}${path}`, {
      method: 'POST',
      body: formData,
      credentials: 'include',
      headers: {
        'Accept-Language': i18n.language || 'en',
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => null);
      notifyIfSessionLost(response.status, path, errorData?.error?.code);
      if (errorData?.error?.message) {
        throw new ApiError(
          response.status,
          errorData.error.code || 'UNKNOWN_ERROR',
          serverSentence(errorData.error.message),
          errorData.error.details
        );
      }
      throw new ApiError(
        response.status,
        'UNKNOWN_ERROR',
        requestFailedMessage(response.status, response.statusText, `${this.baseURL}${path}`),
      );
    }

    return response.json();
  }
}

export const api = new ApiClient({ baseURL: '/api' });
