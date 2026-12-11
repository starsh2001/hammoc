/**
 * Story BS-29: client API wrapper for `GET /api/harness/onboarding-status`.
 */

import type { EngineProvider, HarnessOnboardingStatus } from '@hammoc/shared';
import { api } from './client';

/** `engine` omitted = the server judges for the project's default engine. */
export async function fetchOnboardingStatus(
  projectSlug: string,
  engine?: EngineProvider,
): Promise<HarnessOnboardingStatus> {
  const engineParam = engine ? `&engine=${engine}` : '';
  return api.get<HarnessOnboardingStatus>(
    `/harness/onboarding-status?projectSlug=${encodeURIComponent(projectSlug)}${engineParam}`,
  );
}
