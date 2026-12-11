/**
 * Client API wrapper for the transcript retention (`cleanupPeriodDays`)
 * endpoints. Errors (including `HARNESS_STALE_WRITE`) propagate as `ApiError`
 * instances so the panel can branch on `err.code`.
 */

import type {
  HarnessTranscriptRetentionResponse,
  HarnessTranscriptRetentionUpdateRequest,
  HarnessTranscriptRetentionUpdateResponse,
} from '@hammoc/shared';
import { api } from './client';

function endpoint(projectSlug: string): string {
  return `/harness/transcript-retention?projectSlug=${encodeURIComponent(projectSlug)}`;
}

export async function getTranscriptRetention(projectSlug: string): Promise<HarnessTranscriptRetentionResponse> {
  return api.get<HarnessTranscriptRetentionResponse>(endpoint(projectSlug));
}

export async function updateTranscriptRetention(
  body: HarnessTranscriptRetentionUpdateRequest,
  projectSlug: string,
): Promise<HarnessTranscriptRetentionUpdateResponse> {
  return api.put<HarnessTranscriptRetentionUpdateResponse>(endpoint(projectSlug), body);
}
