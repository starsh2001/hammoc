/**
 * Board API Service
 * Client-side API service for Board operations
 * [Source: Story 21.2 - Task 1]
 */

import { api } from './client.js';
import type {
  BoardResponse,
  BoardItem,
  CreateIssueRequest,
  UpdateIssueRequest,
  UploadAttachmentResponse,
} from '@hammoc/shared';

// Issue / story ids are file names and attachment names are user-chosen: '#', '?', '%' in them
// must stay part of the path segment instead of turning into URL syntax.
const seg = encodeURIComponent;

export const boardApi = {
  getBoard: (projectSlug: string) =>
    api.get<BoardResponse>(`/projects/${projectSlug}/board`),

  createIssue: (projectSlug: string, data: CreateIssueRequest) =>
    api.post<BoardItem>(`/projects/${projectSlug}/board/issues`, data),

  updateIssue: (projectSlug: string, issueId: string, data: UpdateIssueRequest) =>
    api.patch<BoardItem>(`/projects/${projectSlug}/board/issues/${seg(issueId)}`, data),

  deleteIssue: (projectSlug: string, issueId: string) =>
    api.delete<{ message: string }>(`/projects/${projectSlug}/board/issues/${seg(issueId)}`),

  legacyIssueCount: (projectSlug: string) =>
    api.get<{ count: number }>(`/projects/${projectSlug}/board/issues-legacy-count`),

  migrateIssues: (projectSlug: string) =>
    api.post<{ migrated: number }>(`/projects/${projectSlug}/board/issues-migrate`),

  /** `expectedStatus`: write only while the story still has it (else 409 STORY_STATUS_CONFLICT). */
  updateStoryStatus: (projectSlug: string, storyId: string, status: string, expectedStatus?: string) =>
    api.patch<{ message: string }>(
      `/projects/${projectSlug}/board/stories/${seg(storyId)}`,
      expectedStatus === undefined ? { status } : { status, expectedStatus },
    ),

  uploadAttachment: (projectSlug: string, issueId: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.upload<UploadAttachmentResponse>(
      `/projects/${projectSlug}/board/issues/${seg(issueId)}/attachments`,
      formData
    );
  },

  deleteAttachment: (projectSlug: string, issueId: string, filename: string) =>
    api.delete<{ message: string }>(`/projects/${projectSlug}/board/issues/${seg(issueId)}/attachments/${seg(filename)}`),

  getAttachmentUrl: (projectSlug: string, issueId: string, filename: string) =>
    `/api/projects/${projectSlug}/board/issues/${seg(issueId)}/attachments/${seg(filename)}`,

  getNextNum: (projectSlug: string, type: 'BS' | 'epic') =>
    api.get<{ nextNum: number }>(`/projects/${projectSlug}/board/next-num?type=${type}`),
};
