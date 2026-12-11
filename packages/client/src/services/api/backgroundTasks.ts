/**
 * ISSUE-134 — background work that outlived its turn.
 *
 * Three calls against one session: what is still outstanding, what one task is
 * writing, and stop one task.
 */

import { api } from './client';
import type {
  BackgroundTaskOutputResponse,
  KillBackgroundTaskResponse,
  SessionBackgroundTasksResponse,
} from '@hammoc/shared';

const base = (projectSlug: string, sessionId: string) =>
  `/projects/${projectSlug}/sessions/${sessionId}/background-tasks`;

export const backgroundTasksApi = {
  list: (projectSlug: string, sessionId: string) =>
    api.get<SessionBackgroundTasksResponse>(base(projectSlug, sessionId)),

  output: (projectSlug: string, sessionId: string, toolUseId: string) =>
    api.get<BackgroundTaskOutputResponse>(`${base(projectSlug, sessionId)}/${toolUseId}/output`),

  kill: (projectSlug: string, sessionId: string, toolUseId: string) =>
    api.post<KillBackgroundTaskResponse>(`${base(projectSlug, sessionId)}/${toolUseId}/kill`, {}),
};
