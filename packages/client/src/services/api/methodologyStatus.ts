/**
 * Methodology Status API Service (Epic 43, Story 43.2)
 *
 * Client-side wrapper for the unified methodology-status endpoint. The server
 * resolves the active methodology and returns a discriminated envelope, so the
 * client never has to know the methodology before calling.
 */

import { api } from './client.js';
import type {
  GrovespecReviewEvidence,
  MethodologyStatusEnvelope,
  WeavedocMaterialFragmentsAnswer,
  WeavedocSearchAnswer,
} from '@hammoc/shared';

export const methodologyStatusApi = {
  /** Fetch the active methodology's status envelope for a project */
  getStatus: (projectSlug: string) =>
    api.get<MethodologyStatusEnvelope>(`/projects/${projectSlug}/methodology-status`),

  /** On-demand review evidence for one GroveSpec node (Story BS-43) — never polled */
  getGrovespecReviewEvidence: (projectSlug: string, nodeId: string) =>
    api.get<GrovespecReviewEvidence>(
      `/projects/${projectSlug}/grovespec/review-evidence/${encodeURIComponent(nodeId)}`,
    ),

  /** One WeaveDoc search over cards and the materials' own lines (WeaveDoc 0.11.0) — on demand only */
  searchWeavedoc: (projectSlug: string, query: string) =>
    api.get<WeavedocSearchAnswer>(`/projects/${projectSlug}/weavedoc/search?q=${encodeURIComponent(query)}`),

  /** One WeaveDoc material's fragments with their current effect — computed when asked, never stored */
  getWeavedocMaterialFragments: (projectSlug: string, materialId: string) =>
    api.get<WeavedocMaterialFragmentsAnswer>(
      `/projects/${projectSlug}/weavedoc/materials/${encodeURIComponent(materialId)}/fragments`,
    ),
};
