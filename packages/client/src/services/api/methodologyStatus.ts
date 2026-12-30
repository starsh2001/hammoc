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
  WeavedocSearchAnswer,
  WeavedocTruthEvidenceAnswer,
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

  /** One WeaveDoc search over the current facts (search protocol 2, WeaveDoc 0.12.0) — on demand only */
  searchWeavedoc: (projectSlug: string, query: string) =>
    api.get<WeavedocSearchAnswer>(`/projects/${projectSlug}/weavedoc/search?q=${encodeURIComponent(query)}`),

  /** One WeaveDoc truth's grounding (`truth evidence`) — an audit read, on demand only */
  getWeavedocTruthEvidence: (projectSlug: string, truthId: string) =>
    api.get<WeavedocTruthEvidenceAnswer>(
      `/projects/${projectSlug}/weavedoc/truths/${encodeURIComponent(truthId)}/evidence`,
    ),
};
