/**
 * API Client - REST API 통신을 위한 HTTP 클라이언트
 * [Source: docs/architecture/10-frontend-architecture.md - HTTP Client Layer]
 * [Source: Story 2.2 - Task 6]
 * [Extended: Story 3.6 - Task 4: AbortController support]
 * [Extended: Epic 22 - Accept-Language header from i18next]
 */

import i18n from '../../i18n';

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
        ...options.headers,
      },
    });

    if (!response.ok) {
      if (response.status === 401 && !AUTH_STATE_PATHS.has(path) && unauthorizedHandler) {
        unauthorizedHandler();
      }
      const errorData = await response.json().catch(() => null);
      if (errorData?.error?.message) {
        throw new ApiError(
          response.status,
          errorData.error.code || 'UNKNOWN_ERROR',
          errorData.error.message,
          errorData.error.details
        );
      }
      // Non-JSON error response (e.g. proxy 502, HTML error page)
      const url = `${this.baseURL}${path}`;
      throw new ApiError(
        response.status,
        'UNKNOWN_ERROR',
        `요청 실패 (${response.status} ${response.statusText}) - ${url}`,
      );
    }

    // 204 No Content (or Content-Length: 0): body is empty — skip JSON parse.
    // Callers of api.delete<void> / api.post<void> rely on this path.
    if (response.status === 204 || response.headers.get('content-length') === '0') {
      return undefined as T;
    }

    return response.json();
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: 'GET' });
  }

  async post<T>(path: string, data?: unknown, options?: { signal?: AbortSignal }): Promise<T> {
    return this.request<T>(path, {
      method: 'POST',
      body: data ? JSON.stringify(data) : undefined,
      signal: options?.signal,
    });
  }

  async put<T>(path: string, data?: unknown): Promise<T> {
    return this.request<T>(path, {
      method: 'PUT',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  async patch<T>(path: string, data?: unknown, options?: { headers?: Record<string, string> }): Promise<T> {
    return this.request<T>(path, {
      method: 'PATCH',
      body: data ? JSON.stringify(data) : undefined,
      headers: options?.headers,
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
      if (response.status === 401 && !AUTH_STATE_PATHS.has(path) && unauthorizedHandler) {
        unauthorizedHandler();
      }
      const errorData = await response.json().catch(() => null);
      throw new ApiError(
        response.status,
        errorData?.error?.code || 'UNKNOWN_ERROR',
        errorData?.error?.message || `요청 실패 (${response.status} ${response.statusText})`,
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
      if (errorData?.error?.message) {
        throw new ApiError(
          response.status,
          errorData.error.code || 'UNKNOWN_ERROR',
          errorData.error.message,
          errorData.error.details
        );
      }
      const url = `${this.baseURL}${path}`;
      throw new ApiError(
        response.status,
        'UNKNOWN_ERROR',
        `요청 실패 (${response.status} ${response.statusText}) - ${url}`,
      );
    }

    return response.json();
  }
}

export const api = new ApiClient({ baseURL: '/api' });
