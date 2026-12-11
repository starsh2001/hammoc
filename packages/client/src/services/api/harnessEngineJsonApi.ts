/**
 * RU-10.1.2 v2 #18: rewrite a file the engine skips (comments / trailing commas)
 * in the engine's format. Errors (including `HARNESS_STALE_WRITE`) propagate as
 * `ApiError` instances.
 */

import type { HarnessEngineJsonNormalizeRequest, HarnessEngineJsonNormalizeResponse } from '@hammoc/shared';
import { api } from './client';

export async function normalizeEngineJson(body: HarnessEngineJsonNormalizeRequest): Promise<HarnessEngineJsonNormalizeResponse> {
  return api.post<HarnessEngineJsonNormalizeResponse>('/harness/engine-json/normalize', body);
}
