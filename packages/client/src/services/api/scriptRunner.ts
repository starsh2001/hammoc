/**
 * Script-runner hub API (Story 54.3) — `/api/projects/:projectSlug/runner/*`,
 * plus the cross-project `/api/runner/runs`.
 */

import { api } from './client.js';
import type {
  RunnerAffectedInstance,
  RunnerDryRunResult,
  RunnerInstanceDetail,
  RunnerInstanceListResponse,
  RunnerInstanceRow,
  RunnerInstanceSource,
  RunnerResumeResponse,
  RunnerScriptEntry,
  RunnerRunLevel,
  RunnerRunsResponse,
  RunnerScriptRead,
  RunnerScriptSaved,
} from '@hammoc/shared';

export type RunnerLaunchInput = { scriptName: string; args?: unknown } | { source: string; args?: unknown };
/** Create alone can name an unsaved run: `label` is its display base
 * ("bmad-auto #N"; absent = "ad-hoc #N"). A dry run names nothing. */
export type RunnerCreateInput = (
  | { scriptName: string; args?: unknown }
  | { source: string; args?: unknown; label?: string }
) & {
  /** The run level the person picked when the project's permission setting would
   * leave the run waiting for approvals (see useRunnerLaunch). */
  runLevel?: RunnerRunLevel;
};

const base = (projectSlug: string) => `/projects/${encodeURIComponent(projectSlug)}/runner`;
const inst = (projectSlug: string, instanceId: string) =>
  `${base(projectSlug)}/instances/${encodeURIComponent(instanceId)}`;

export const scriptRunnerApi = {
  listInstances: (projectSlug: string) => api.get<RunnerInstanceListResponse>(`${base(projectSlug)}/instances`),

  /** Every project's runs — stopped, running, recently ended (Hami's runs page). */
  listRuns: () => api.get<RunnerRunsResponse>('/runner/runs'),

  lastLogs: (projectSlug: string, options?: { signal?: AbortSignal }) =>
    api.get<{ lastLogs: Record<string, string> }>(`${base(projectSlug)}/last-logs`, options),

  getInstance: (projectSlug: string, instanceId: string, options?: { signal?: AbortSignal }) =>
    api.get<RunnerInstanceDetail>(inst(projectSlug, instanceId), options),

  createInstance: (projectSlug: string, input: RunnerCreateInput) =>
    api.post<{ instance: RunnerInstanceRow }>(`${base(projectSlug)}/instances`, input),

  /** Story 54.5: the original / current source pair (detail-only, not polled). */
  getInstanceSource: (projectSlug: string, instanceId: string) =>
    api.get<RunnerInstanceSource>(`${inst(projectSlug, instanceId)}/source`),

  dryRun: (projectSlug: string, input: RunnerLaunchInput) =>
    api.post<RunnerDryRunResult>(`${base(projectSlug)}/dry-run`, input),

  pause: (projectSlug: string, instanceId: string) =>
    api.post<{ instance: RunnerInstanceRow }>(`${inst(projectSlug, instanceId)}/pause`, {}),

  /** `source` = edited resume (Story 54.5); absent = the recorded source.
   * `skippedHeld` (Story 59.2): members below left stopped by an interjection. */
  resume: (projectSlug: string, instanceId: string, source?: string) =>
    api.post<RunnerResumeResponse>(
      `${inst(projectSlug, instanceId)}/resume`,
      source !== undefined ? { source } : undefined,
    ),

  abort: (projectSlug: string, instanceId: string) =>
    api.post<{ instance: RunnerInstanceRow }>(`${inst(projectSlug, instanceId)}/abort`),

  /** Delete an ended root instance with its whole tree. */
  deleteInstance: (projectSlug: string, instanceId: string) =>
    api.delete<{ success: true }>(inst(projectSlug, instanceId)),

  releaseSession: (projectSlug: string, instanceId: string, sessionId: string) =>
    api.post<{ success: true }>(`${inst(projectSlug, instanceId)}/release-session`, { sessionId }),

  releaseRestoreFailure: (projectSlug: string, instanceId: string) =>
    api.post<{ releasedSessionIds: string[] }>(
      `${base(projectSlug)}/restore-failures/${encodeURIComponent(instanceId)}/release`,
    ),

  listScripts: (projectSlug: string) => api.get<{ scripts: RunnerScriptEntry[] }>(`${base(projectSlug)}/scripts`),

  readScript: (projectSlug: string, name: string) =>
    api.get<RunnerScriptRead>(`${base(projectSlug)}/scripts/${encodeURIComponent(name)}`),

  createScript: (projectSlug: string, name: string, source: string) =>
    api.post<RunnerScriptSaved>(`${base(projectSlug)}/scripts`, { name, source }),

  /** Story 54.5: optimistic update — HARNESS_STALE_WRITE (409) carries details.currentMtime
   * and details.currentVersion. The version (RU-15.1 v2 #3) also refuses a write that kept the mtime. */
  updateScript: (projectSlug: string, name: string, source: string, expected?: { mtime: string; version?: string }) =>
    api.put<RunnerScriptSaved>(`${base(projectSlug)}/scripts/${encodeURIComponent(name)}`, {
      source,
      ...(expected !== undefined ? { expectedMtime: expected.mtime } : {}),
      ...(expected?.version !== undefined ? { expectedVersion: expected.version } : {}),
    }),

  deleteScript: (projectSlug: string, name: string) =>
    api.delete<{ affectedInstances: RunnerAffectedInstance[] }>(
      `${base(projectSlug)}/scripts/${encodeURIComponent(name)}`,
    ),
};
