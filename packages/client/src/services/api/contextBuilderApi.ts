/**
 * Story 31.2: Client API wrapper for the SessionStart context-builder endpoints.
 *
 * Thin pass-through over the shared `api` fetch client (Story 31.1
 * bmadCoreConfigApi pattern). Errors propagate as `ApiError` so the store can
 * branch on `err.code` (HARNESS_STALE_WRITE → reload/overwrite modal, etc.).
 */

import type {
  ContextBuilderManifest,
  ContextBuilderReadResponse,
  ContextBuilderGenerateResponse,
  ContextBuilderDisableResponse,
  ContextBuilderExternalChangeRequest,
} from '@hammoc/shared';
import { api } from './client';

export async function readContextBuilder(
  projectSlug: string,
): Promise<ContextBuilderReadResponse> {
  return api.get<ContextBuilderReadResponse>(
    `/harness/context-builder/${encodeURIComponent(projectSlug)}`,
  );
}

export async function saveContextBuilder(
  projectSlug: string,
  manifest: ContextBuilderManifest,
  expectedMtime?: string,
  /** RU-15.1 v2 #3: the content version read with `expectedMtime` (refuses a same-mtime change). */
  expectedVersion?: string,
): Promise<ContextBuilderGenerateResponse> {
  return api.put<ContextBuilderGenerateResponse>(
    `/harness/context-builder/${encodeURIComponent(projectSlug)}`,
    { manifest, expectedMtime, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
  );
}

/** Story 62.2: a person's accept / discard of a manifest changed outside Hammoc. */
export async function resolveContextBuilderExternalChange(
  projectSlug: string,
  action: 'accept' | 'discard',
  /** The waiting manifest the panel showed (`null` = deleted) — 409 when another one waits now. */
  expected: ContextBuilderManifest | null,
): Promise<ContextBuilderReadResponse> {
  return api.post<ContextBuilderReadResponse>(
    `/harness/context-builder/${encodeURIComponent(projectSlug)}/external-change`,
    { action, expected } satisfies ContextBuilderExternalChangeRequest,
  );
}

export async function disableContextBuilder(
  projectSlug: string,
  expectedMtime?: string,
  expectedVersion?: string,
): Promise<ContextBuilderDisableResponse> {
  return api.post<ContextBuilderDisableResponse>(
    `/harness/context-builder/${encodeURIComponent(projectSlug)}/disable`,
    { expectedMtime, ...(expectedVersion !== undefined ? { expectedVersion } : {}) },
  );
}
