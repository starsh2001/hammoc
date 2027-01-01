/**
 * Sessions API - Session list and history endpoints
 * [Source: Story 3.4 - Task 1, Story 3.5 - Task 4]
 */

import { api, type SourcedRead } from './client';
import { triggerBlobDownload } from '../../utils/downloadFile';
import type { SessionListResponse, SessionListParams, DeleteSessionResponse, DeleteSessionsBatchResponse, UpdateSessionNameResponse, UpdateSessionPinResponse, SessionOriginListResponse, MarkAllSessionsReadResponse, KickSessionViewersResponse, PromptHistoryData, SessionMcpReloadResponse, SessionEngineRestartResponse } from '@hammoc/shared';

export const sessionsApi = {
  /**
   * List all sessions for a project. `options.read` (Story 66.4): the session list's source-aware
   * read — the answer's source, and the stored copy it draws while it has nothing to show.
   */
  list: (projectSlug: string, options?: SessionListParams & { read?: SourcedRead<SessionListResponse> }) => {
    const params = new URLSearchParams();
    if (options?.includeEmpty) params.set('includeEmpty', 'true');
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.offset) params.set('offset', String(options.offset));
    if (options?.query) params.set('query', options.query);
    if (options?.searchContent) params.set('searchContent', 'true');
    if (options?.contentScanLimit) params.set('contentScanLimit', String(options.contentScanLimit));
    const qs = params.toString();
    const path = `/projects/${projectSlug}/sessions${qs ? `?${qs}` : ''}`;
    return options?.read ? api.getWithSource<SessionListResponse>(path, options.read) : api.get<SessionListResponse>(path);
  },

  /** Delete a single session; `stopAwaiting` = the person confirmed stopping it if it waits for an answer (RU-09.1.2 v2 #46) */
  delete: (projectSlug: string, sessionId: string, options?: { stopAwaiting?: boolean }) =>
    api.delete<DeleteSessionResponse>(`/projects/${projectSlug}/sessions/${sessionId}${options?.stopAwaiting ? '?stopAwaiting=1' : ''}`),

  /** Delete multiple sessions at once; `stopAwaiting` as above, for each of them */
  deleteBatch: (projectSlug: string, sessionIds: string[], options?: { stopAwaiting?: boolean }) =>
    api.post<DeleteSessionsBatchResponse>(`/projects/${projectSlug}/sessions/delete-batch`, { sessionIds, ...(options?.stopAwaiting ? { stopAwaiting: true } : {}) }),

  /** Update or remove a session's custom name */
  updateName: (projectSlug: string, sessionId: string, name: string | null) =>
    api.patch<UpdateSessionNameResponse>(`/projects/${projectSlug}/sessions/${sessionId}/name`, { name }),

  /** Pin or unpin a session */
  updatePin: (projectSlug: string, sessionId: string, pinned: boolean) =>
    api.patch<UpdateSessionPinResponse>(`/projects/${projectSlug}/sessions/${sessionId}/pin`, { pinned }),

  /** Record the dashboard action a button started this conversation for */
  recordOrigin: (projectSlug: string, sessionId: string, origin: string, round?: string) =>
    api.put<{ sessionId: string; origin: string }>(
      `/projects/${projectSlug}/sessions/${sessionId}/origin`,
      round === undefined ? { origin } : { origin, round }
    ),

  /** Stop tracking the conversation on the dashboard — its button starts new work again */
  forgetOrigin: (projectSlug: string, sessionId: string) =>
    api.delete<{ sessionId: string }>(`/projects/${projectSlug}/sessions/${sessionId}/origin`),

  /** The conversations dashboard buttons started that still exist, newest first */
  listOrigins: (projectSlug: string) =>
    api.get<SessionOriginListResponse>(`/projects/${projectSlug}/session-origins`),

  /** Clear every unread mark in the project at once */
  markAllRead: (projectSlug: string) =>
    api.post<MarkAllSessionsReadResponse>(`/projects/${projectSlug}/sessions/read-all`, {}),

  /** Force every connected device out of one session's room */
  kickViewers: (projectSlug: string, sessionId: string) =>
    api.post<KickSessionViewersResponse>(`/projects/${projectSlug}/sessions/${sessionId}/kick-viewers`, {}),

  /** Force every connected device out of every session room in the project */
  kickAllViewers: (projectSlug: string) =>
    api.post<KickSessionViewersResponse>(`/projects/${projectSlug}/sessions/kick-all-viewers`, {}),

  /** ISSUE-192: attach MCP servers configured since the conversation's engine started (no restart) */
  reloadMcp: (projectSlug: string, sessionId: string) =>
    api.post<SessionMcpReloadResponse>(`/projects/${projectSlug}/sessions/${sessionId}/engine/mcp-reload`, {}),

  /** ISSUE-192: restart the conversation's engine (now, or once its turn ends) */
  restartEngine: (projectSlug: string, sessionId: string) =>
    api.post<SessionEngineRestartResponse>(`/projects/${projectSlug}/sessions/${sessionId}/engine/restart`, {}),

  /** Get prompt history for a session */
  getPromptHistory: (projectSlug: string, sessionId: string) =>
    api.get<PromptHistoryData>(`/projects/${projectSlug}/sessions/${sessionId}/prompt-history`),

  /** Save prompt history for a session. `keepalive` lets the request outlive the page (the page-hide save). */
  savePromptHistory: (projectSlug: string, sessionId: string, data: PromptHistoryData, options?: { keepalive?: boolean }) =>
    api.put<void>(`/projects/${projectSlug}/sessions/${sessionId}/prompt-history`, data, { keepalive: options?.keepalive }),

  /**
   * Export a full session (all branches) as a Markdown file download.
   * The server sets the filename via Content-Disposition; fallbackName/sessionId
   * are only used if that header is missing.
   */
  exportSession: async (projectSlug: string, sessionId: string, fallbackName?: string) => {
    const { blob, filename } = await api.download(
      `/projects/${projectSlug}/sessions/${sessionId}/export`,
    );
    triggerBlobDownload(blob, filename || `${fallbackName || sessionId}.md`);
  },
};
