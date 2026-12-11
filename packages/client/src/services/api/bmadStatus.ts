/**
 * BMad Status API Service
 * Client-side API service for BMad project status
 * [Source: Story 12.2 - Task 1]
 */

import { api } from './client.js';
import type { BmadStatusResponse, StoryCatalogInfo } from '@hammoc/shared';

export const bmadStatusApi = {
  /** Fetch BMad project status (documents, epics, stories) */
  getStatus: (projectSlug: string) =>
    api.get<BmadStatusResponse>(`/projects/${projectSlug}/bmad-status`),

  /** Story-catalog extraction (Story 55.5 — migrated from the retired queue
   *  namespace; consumed by the runner story launcher). A read catalog with no
   *  PRD answers 200 with empty `stories` and the reason in `error`; a catalog
   *  that cannot be read is an HTTP error (thrown as `ApiError`). */
  getStoryCatalog: (projectSlug: string) =>
    api.get<{ stories: StoryCatalogInfo[]; error?: string }>(`/projects/${projectSlug}/story-catalog`),
};
