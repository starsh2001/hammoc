/**
 * Prompt Schedules API (Story 50.4, Epic 50) — the reservation ledger's REST client.
 *
 * No store behind this: the schedule panel is fetch-on-mount + refetch-after-action
 * (SM Decision 3 — zero socket events, zero global consumers). Creation refusals
 * arrive as ApiError with the ledger's discriminated `kind` in `details`; the
 * screen maps kinds to copy and never re-judges anything.
 */

import { api } from './client';
import type {
  AutoResumeDecisionResponse,
  PromptScheduleCreateRequest,
  PromptScheduleEntry,
  PromptScheduleListResponse,
} from '@hammoc/shared';

/** The ledger's creation-refusal kinds, as carried in ApiError.details.kind. */
export type PromptScheduleCreateRefusalKind =
  | 'cap'
  | 'clamp-rejected'
  | 'past-fire-time'
  | 'invalid-recurrence';

export const promptSchedulesApi = {
  list: () => api.get<PromptScheduleListResponse>('/prompt-schedules'),

  /** Refusals throw ApiError(400/409) with `details.kind` — see the dialog's kind → copy map. */
  create: (body: PromptScheduleCreateRequest) =>
    api.post<{ entry: PromptScheduleEntry }>('/prompt-schedules', body),

  /** not-found → 404, not-active → 409 (both as thrown ApiError). */
  cancel: (id: string) => api.post<{ ok: true }>(`/prompt-schedules/${encodeURIComponent(id)}/cancel`, {}),

  /**
   * Last auto-resume judgment for a limit error card. `decision: null` means
   * "no recorded judgment" (memory-only on the server), never "no reservation".
   */
  autoResumeDecision: (params: { sessionId?: string; projectSlug?: string }) => {
    const query = new URLSearchParams();
    if (params.sessionId) query.set('sessionId', params.sessionId);
    if (params.projectSlug) query.set('projectSlug', params.projectSlug);
    return api.get<AutoResumeDecisionResponse>(`/prompt-schedules/auto-resume-decision?${query.toString()}`);
  },
};
