/**
 * Representative API (Story 60.1)
 */

import type {
  RepresentativeNewsList,
  RepresentativeNewsPreview,
  RepresentativeNewsReadRequest,
  RepresentativeNewsReadResponse,
  RepresentativeOpenResponse,
  RepresentativeStartConversationResponse,
  RepresentativeSummary,
} from '@hammoc/shared';
import { api } from './client';

export const representativeApi = {
  /** Open the representative's residence, creating it on first use. */
  open: () => api.post<RepresentativeOpenResponse>('/representative/open'),
  /** Story 60.5: the representative row's summary (never creates the residence). */
  summary: () => api.get<RepresentativeSummary>('/representative/summary'),
  /** Story 63.2: the Hami news list (unread items, errors and stops first). */
  news: () => api.get<RepresentativeNewsList>('/representative/news'),
  /** Story 63.2: one news item's last answer — never marks it read. */
  newsPreview: (id: string) =>
    api.get<RepresentativeNewsPreview>(`/representative/news/preview?id=${encodeURIComponent(id)}`),
  /** Story 63.2: mark items read as the screen saw them, or all up to a list's `asOf`. */
  newsRead: (body: RepresentativeNewsReadRequest) =>
    api.post<RepresentativeNewsReadResponse>('/representative/news/read', body),
  /** Story 63.5: hand Hami a new job — the server opens the conversation in the background. */
  startConversation: (content: string) =>
    api.post<RepresentativeStartConversationResponse>('/representative/conversations', { content }),
};
