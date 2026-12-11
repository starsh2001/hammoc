/**
 * Story BS-27: Client API wrapper for the harness output style endpoints.
 *
 * Errors (including the `HARNESS_STALE_WRITE` envelope) propagate as
 * `ApiError` instances so the store can branch on `err.code`.
 */

import type {
  HarnessOutputStyleApplyRequest,
  HarnessOutputStyleApplyResponse,
  HarnessOutputStyleListResponse,
} from '@hammoc/shared';
import { api } from './client';

function withProjectSlug(path: string, projectSlug: string): string {
  return `${path}?projectSlug=${encodeURIComponent(projectSlug)}`;
}

export async function listOutputStyles(projectSlug: string): Promise<HarnessOutputStyleListResponse> {
  return api.get<HarnessOutputStyleListResponse>(withProjectSlug('/harness/output-styles', projectSlug));
}

export async function applyOutputStyle(
  body: HarnessOutputStyleApplyRequest,
  projectSlug: string,
): Promise<HarnessOutputStyleApplyResponse> {
  return api.put<HarnessOutputStyleApplyResponse>(
    withProjectSlug('/harness/output-styles/active', projectSlug),
    body,
  );
}
