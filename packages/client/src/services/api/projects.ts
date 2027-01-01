/**
 * Projects API - Project list endpoints
 * [Source: Story 3.2 - Task 1]
 * [Extended: Story 3.6 - Task 4: Project creation API]
 */

import { api, type SourcedRead } from './client';
import { socketIdHeader } from './socketHeader';
import type {
  ProjectInfo,
  ProjectListResponse,
  CreateProjectRequest,
  CreateProjectResponse,
  DeleteProjectResponse,
  ValidatePathResponse,
  BmadVersionsResponse,
  UpdateProjectSettingsRequest,
  ProjectSettingsApiResponse,
  ProjectSettingsExternalChangeRequest,
  SessionPermissionExternalChangeResponse,
  SessionPermissionExternalChangeRequest,
  PermissionMode,
  ProjectSystemPromptResponse,
  CodexInstructionsPreviewResponse,
  Methodology,
  MethodologyBundlesResponse,
  SetupMethodologyResponse,
  MethodologyTransitionPreview,
  TransitionMethodologyRequest,
  TransitionMethodologyResponse,
  GrovespecUpgradeResult,
  WeavedocUpgradeResult,
  RelocationPlanResponse,
  RelocationStartResponse,
  RelocationListResponse,
  RelocationEventsResponse,
  RelocationForgetResponse,
  ProjectArchivePreview,
  ProjectArchiveResponse,
  ProjectArchiveListResponse,
  ProjectArchiveRestoreResponse,
} from '@hammoc/shared';

/**
 * RU-09.1.1 v2 #90: the server lists a project again, hidden, under each old name a 1.9.0
 * screen may still hold, so that screen finds it. This screen knows those names from the
 * project's `legacySlugs` (and moves such an address to the current one): one item per project.
 */
export function withoutLegacyCopies(projects: ProjectInfo[]): ProjectInfo[] {
  const legacy = new Set(projects.flatMap((p) => p.legacySlugs ?? []));
  return legacy.size === 0 ? projects : projects.filter((p) => !legacy.has(p.projectSlug));
}

export const projectsApi = {
  /**
   * List all projects. `read` (Story 66.4): the list screen's source-aware read — the answer's
   * source, and the stored copy it draws while it has nothing to show (both one item per project).
   */
  list: async (read?: SourcedRead<ProjectListResponse>): Promise<ProjectListResponse> => {
    const onePerProject = (r: ProjectListResponse): ProjectListResponse => ({ ...r, projects: withoutLegacyCopies(r.projects) });
    if (!read) return onePerProject(await api.get<ProjectListResponse>('/projects'));
    const { onSource, onCopy } = read;
    return onePerProject(await api.getWithSource<ProjectListResponse>('/projects', {
      onSource,
      ...(onCopy ? { onCopy: (copy, source) => onCopy(onePerProject(copy), source) } : {}),
    }));
  },

  /** Create a new project */
  create: (data: CreateProjectRequest, options?: { signal?: AbortSignal }) =>
    api.post<CreateProjectResponse>('/projects', data, options),

  /** Delete a project. Optionally also deletes project files on disk. */
  delete: (projectSlug: string, deleteFiles = false) =>
    api.delete<DeleteProjectResponse>(`/projects/${projectSlug}${deleteFiles ? '?deleteFiles=true' : ''}`),

  /** Validate a directory path */
  validatePath: (path: string, options?: { signal?: AbortSignal }) =>
    api.post<ValidatePathResponse>('/projects/validate-path', { path }, options),

  /** @deprecated Use setupMethodology. Setup BMad for an existing non-BMad project */
  setupBmad: (projectSlug: string, bmadVersion?: string) =>
    api.post<{ project: ProjectInfo }>(`/projects/${projectSlug}/setup-bmad`, { bmadVersion }),

  /** @deprecated Use methodologyBundles. List available BMad method versions */
  bmadVersions: () => api.get<BmadVersionsResponse>('/projects/bmad-versions'),

  /** Install a methodology into an existing project (Story 43.4) */
  setupMethodology: (projectSlug: string, methodology: Methodology, version?: string) =>
    api.post<SetupMethodologyResponse>(`/projects/${projectSlug}/setup-methodology`, { methodology, version }),

  /** List installable methodologies with their available versions (Story 43.4) */
  methodologyBundles: () => api.get<MethodologyBundlesResponse>('/projects/methodology-bundles'),

  /** Build the file-picker preview for a methodology transition (Story 43.5) */
  methodologyTransitionPreview: (projectSlug: string, target: Methodology) =>
    api.get<MethodologyTransitionPreview>(
      `/projects/${projectSlug}/methodology-transition/preview?target=${encodeURIComponent(target)}`,
    ),

  /** Transition a project's active methodology to another, archiving outgoing files (Story 43.5) */
  transitionMethodology: (projectSlug: string, body: TransitionMethodologyRequest) =>
    api.post<TransitionMethodologyResponse>(`/projects/${projectSlug}/transition-methodology`, body),

  /** Move a GroveSpec project onto a newer bundled GroveSpec — the runtime swap, then the migrations, a commit each (Story BS-52) */
  upgradeGrovespec: (projectSlug: string, version?: string) =>
    api.post<GrovespecUpgradeResult>(`/projects/${projectSlug}/grovespec-upgrade`, version ? { version } : {}),

  /** Move a WeaveDoc project onto a newer bundled WeaveDoc, a schema-3 mine onto schema 4 — a commit each (Story BS-54) */
  upgradeWeavedoc: (projectSlug: string, version?: string) =>
    api.post<WeavedocUpgradeResult>(`/projects/${projectSlug}/weavedoc-upgrade`, version ? { version } : {}),

  /** Get project settings with effective (merged) values */
  getSettings: (projectSlug: string) =>
    api.get<ProjectSettingsApiResponse>(`/projects/${projectSlug}/settings`),

  /** Update project settings (.hammoc/settings.json). Attaches the socket-id
   *  header so the server can exclude this browser from the broadcast. */
  updateSettings: (projectSlug: string, settings: UpdateProjectSettingsRequest) =>
    api.patch<ProjectSettingsApiResponse>(`/projects/${projectSlug}/settings`, settings, { headers: socketIdHeader() }),

  /** Story 62.2: a person's accept / discard of protected settings changed outside Hammoc. */
  resolveSettingsExternalChange: (projectSlug: string, body: ProjectSettingsExternalChangeRequest) =>
    api.post<ProjectSettingsApiResponse>(`/projects/${projectSlug}/settings/external-change`, body),

  /** Story 62.2: a conversation's remembered permission mode and its waiting hand edit. */
  getSessionPermissionExternalChange: (projectSlug: string, sessionId: string) =>
    api.get<SessionPermissionExternalChangeResponse>(
      `/projects/${projectSlug}/sessions/${encodeURIComponent(sessionId)}/permission-external-change`,
    ),

  /** Story 62.2: accept / discard that hand edit — `expected` is the waiting mode shown (409 when it changed since). */
  resolveSessionPermissionExternalChange: (
    projectSlug: string,
    sessionId: string,
    action: 'accept' | 'discard',
    expected: PermissionMode | null,
  ) =>
    api.post<SessionPermissionExternalChangeResponse>(
      `/projects/${projectSlug}/sessions/${encodeURIComponent(sessionId)}/permission-external-change`,
      { action, expected } satisfies SessionPermissionExternalChangeRequest,
    ),

  /** Get structured system prompt sections and resolved preview */
  getSystemPrompt: (projectSlug: string) =>
    api.get<ProjectSystemPromptResponse>(`/projects/${projectSlug}/system-prompt`),

  /** Get assembled + resolved Codex instructions preview (Story 44.6) */
  getCodexInstructions: (projectSlug: string) =>
    api.get<CodexInstructionsPreviewResponse>(`/projects/${projectSlug}/codex-instructions`),

  /** Story BS-35: preview a move of the project to `to` (no side effects) */
  relocatePlan: (projectSlug: string, to: string) =>
    api.post<RelocationPlanResponse>(`/projects/${projectSlug}/relocate/plan`, { to }),

  /** Story BS-35: move the project — answers once the pre-checks pass; the move reports over sockets */
  relocate: (projectSlug: string, to: string, confirmRecentWrites?: boolean) =>
    api.post<RelocationStartResponse>(`/projects/${projectSlug}/relocate`, {
      to,
      ...(confirmRecentWrites ? { confirmRecentWrites: true } : {}),
    }),

  /** Story BS-35: journaled moves — the unfinished ones, or the project's last finished one */
  relocations: (query: { state: 'unfinished' } | { projectSlug: string }) =>
    api.get<RelocationListResponse>(
      'state' in query
        ? '/relocations?state=unfinished'
        : `/relocations?projectSlug=${encodeURIComponent(query.projectSlug)}`,
    ),

  /**
   * SR-D v2 #15: relocation runs that finished after `cursor` — what a browser missed while its
   * socket was down. Without a cursor it answers the current position only (and recent runs).
   */
  relocationEvents: (cursor?: { epoch: string; after: number }) =>
    api.get<RelocationEventsResponse>(
      cursor
        ? `/relocations/events?epoch=${encodeURIComponent(cursor.epoch)}&after=${cursor.after}`
        : '/relocations/events',
    ),

  /** Story BS-35: undo a move by its journal id */
  undoRelocation: (journalId: string) =>
    api.post<RelocationStartResponse>(`/relocations/${encodeURIComponent(journalId)}/undo`),

  /** Story BS-35: delete a finished move's undo backup (it can no longer be undone) */
  forgetRelocationBackup: (journalId: string) =>
    api.delete<RelocationForgetResponse>(`/relocations/${encodeURIComponent(journalId)}/backup`),

  /** Open project root directory in the system's default file explorer (localhost only) */
  openExplorer: (projectSlug: string) =>
    api.post<{ success: boolean }>(`/projects/${projectSlug}/open-explorer`),
  /** ISSUE-195: what archiving this project would pack, leave out and stop */
  archivePreview: (projectSlug: string) =>
    api.get<ProjectArchivePreview>(`/projects/${projectSlug}/archive/preview`),

  /** ISSUE-195: pack the project and its conversation records, then remove the originals */
  archive: (projectSlug: string) =>
    api.post<ProjectArchiveResponse>(`/projects/${projectSlug}/archive`),

  /** ISSUE-195: archived projects kept in the Hammoc data folder */
  listArchives: () => api.get<ProjectArchiveListResponse>('/project-archives'),

  /** ISSUE-195: unpack an archive back to its original paths */
  restoreArchive: (archiveId: string) =>
    api.post<ProjectArchiveRestoreResponse>(`/project-archives/${encodeURIComponent(archiveId)}/restore`),

  /** ISSUE-195: delete an archive for good */
  deleteArchive: (archiveId: string) =>
    api.delete<{ success: boolean }>(`/project-archives/${encodeURIComponent(archiveId)}`),
};
