/**
 * Project Store - Zustand store for project list state
 * [Source: Story 3.2 - Task 2]
 * [Extended: Story 3.6 - Task 5: Project creation state]
 */

import { create } from 'zustand';
import type {
  ProjectInfo,
  CreateProjectRequest,
  CreateProjectResponse,
  ValidatePathResponse,
  Methodology,
  MethodologyBundle,
  ProjectRelocatedEvent,
  ProjectListChangeEvent,
  ProjectRelocationFailedEvent,
  ProjectRelocationProgressEvent,
  RelocationKind,
  RelocationPlanResponse,
  RelocationRecord,
  RelocationStartResponse,
} from '@hammoc/shared';
import { toast } from 'sonner';
import { projectsApi } from '../services/api/projects';
import { ApiError, type ReadSource } from '../services/api/client';
import { getSocket } from '../services/socket';
import { invalidateSlashCommandsCache, SLASH_COMMANDS_CHANGED_EVENT } from '../hooks/useSlashCommands';
import i18n from '../i18n';

/**
 * Options form for createProject (Story 43.4). Selected at runtime when the 2nd
 * arg to createProject is an object (vs a boolean, the deprecated positional form).
 */
export interface CreateProjectOptions {
  methodology?: Methodology;
  methodologyVersion?: string;
  /** @deprecated legacy BMad boolean; prefer `methodology`. */
  setupBmad?: boolean;
  /** @deprecated legacy BMad version; prefer `methodologyVersion`. */
  bmadVersion?: string;
}

/** Story BS-35: one project relocation (or undo) as this browser knows it. */
export interface RelocationRunState {
  relocationId: string;
  kind: RelocationKind;
  projectSlug: string;
  status: 'running' | 'succeeded' | 'failed';
  progress?: Pick<ProjectRelocationProgressEvent, 'step' | 'total' | 'label' | 'provider' | 'stepKind' | 'longStep'>;
  result?: ProjectRelocatedEvent;
  failure?: ProjectRelocationFailedEvent;
  /** Started from this browser (its outcome is announced here by a toast). */
  initiatedHere: boolean;
}

interface ProjectState {
  projects: ProjectInfo[];
  /** True once a list read has succeeded — an empty `projects` alone cannot tell "read, none" from "not read yet". */
  hasListed: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  /**
   * Story 66.4 (AC 1, 5): where the list shown came from and the moment it describes — a server
   * answer, or a stored copy (drawn while nothing else could be). Null until a read drew one.
   * With `isLoading` / `isRefreshing` (reading) and `error` (the last read failed) it is the
   * list's state the header draws.
   */
  listSource: ReadSource | null;
  // Story 3.6 - Project creation state
  isCreating: boolean;
  createError: string | null;
  pathValidation: ValidatePathResponse | null;
  // True while `pathValidation` is the placeholder made because the request got
  // no server answer (network drop, server restart, 5xx) — not a verdict on the
  // path, so asking again is meaningful and callers must not treat it as settled.
  pathValidationFailed: boolean;
  isValidating: boolean;
  // BMad versions (@deprecated — use methodologyBundles)
  bmadVersions: string[];
  isFetchingVersions: boolean;
  // Installable methodologies + versions (Story 43.4)
  methodologyBundles: MethodologyBundle[];
  isFetchingBundles: boolean;
  /** Non-null when the last bundles fetch failed — the picker shows it with a retry. */
  bundlesError: string | null;
  // Hidden projects (server-based via .hammoc/settings.json)
  showHidden: boolean;
  /** @internal monotonic counter to discard stale fetchProjects responses */
  _fetchVersion: number;
  // ── Story BS-35: project relocation ──
  relocationRuns: Record<string, RelocationRunState>;
  /** The run the relocation dialog is showing — its outcome is not toasted. */
  watchedRelocationId: string | null;
  /** Moves the tool left unfinished — the project list's banner. */
  unfinishedRelocations: RelocationRecord[];
  /**
   * The `project:relocated` events seen, oldest first (the last {@link RELOCATED_LOG_LIMIT}) —
   * the app-level address rewrite follows each once. A list, not the last one: a reconnect
   * catch-up delivers several at once, and a screen must follow a chain of moves (SR-D v2 #15).
   */
  relocatedLog: ProjectRelocatedEvent[];
}

interface ProjectActions {
  fetchProjects: () => Promise<void>;
  clearError: () => void;
  /**
   * Reflect a conversation-turn boundary in the project list: refresh the card
   * timestamp, and when a new stream started move the project to the top.
   * Called from the dashboard status listener when a project's running-stream
   * count changes.
   */
  noteProjectActivity: (projectSlug: string, streamStarted: boolean) => void;
  deleteProject: (projectSlug: string, deleteFiles?: boolean) => Promise<boolean>;
  /** @deprecated Use installMethodology. Setup BMad for an existing project. */
  setupBmad: (projectSlug: string, bmadVersion?: string) => Promise<{ success: boolean; error?: string }>;
  /** Install a methodology into an existing project (Story 43.4). */
  installMethodology: (
    projectSlug: string,
    methodology: Methodology,
    version?: string,
  ) => Promise<{ success: boolean; error?: string }>;
  /**
   * Transition an existing project's active methodology to another (Story 43.5).
   * `archivePaths` = relative paths the user chose to isolate; `target='none'`
   * archives-only. On success, invalidates the slash-command palette cache so the
   * chat autocomplete reflects the swapped `.claude/commands/**` subtree (AC3).
   */
  transitionMethodology: (
    projectSlug: string,
    target: Methodology,
    archivePaths: string[],
    version?: string,
  ) => Promise<{ success: boolean; error?: string }>;
  // Story 3.6 - Project creation actions.
  // Overloaded (Story 43.4): a boolean 2nd arg is the @deprecated positional form
  // (path, setupBmad, bmadVersion?); an object 2nd arg is the opts form.
  createProject: {
    (path: string, setupBmad: boolean, bmadVersion?: string): Promise<CreateProjectResponse | null>;
    (path: string, opts?: CreateProjectOptions): Promise<CreateProjectResponse | null>;
  };
  validatePath: (path: string) => Promise<ValidatePathResponse>;
  clearCreateError: () => void;
  clearPathValidation: () => void;
  abortCreation: () => void;
  /** @deprecated Use fetchMethodologyBundles. */
  fetchBmadVersions: () => Promise<void>;
  fetchMethodologyBundles: () => Promise<void>;
  // Hidden projects (server-based)
  hideProject: (projectSlug: string) => Promise<void>;
  unhideProject: (projectSlug: string) => Promise<void>;
  setShowHidden: (show: boolean) => void;
  // Pinned projects (server-based, same .hammoc/settings.json channel as hidden)
  pinProject: (projectSlug: string) => Promise<void>;
  unpinProject: (projectSlug: string) => Promise<void>;
  /**
   * Multi-device methodology sync (Epic 43): apply `project:settings-changed`
   * broadcasts (install/transition/settings PATCH on another browser) to the
   * project list itself. Without this only the settings panel consumed the
   * broadcast — card badges and overview routing kept a stale methodology until
   * a full list remount. Also `project:list-change` (RU-09.1.1 v2 #29 — a project
   * created or deleted anywhere). Mounted ONCE in App (accountStore.subscribe
   * precedent); returns the unsubscribe cleanup.
   */
  subscribeSettingsSync: () => () => void;
  /**
   * SR-C v2 #14: a methodology status read resolved `methodology` from the project's files
   * as they are now. When the list holds another one (a git checkout or a methodology CLI
   * changed the markers outside Hammoc), the list entry is re-read — the overview routes
   * on it, and would keep the old dashboard showing nothing.
   */
  reconcileMethodology: (projectSlug: string, methodology: Methodology) => void;
  // ── Story BS-35: project relocation ──
  planRelocation: (projectSlug: string, to: string) => Promise<RelocationPlanResponse>;
  /**
   * `shownHere` is asked when the start response arrives: true = a screen still up shows this
   * run's outcome, so the run is watched from that moment and its outcome is not toasted.
   */
  applyRelocation: (projectSlug: string, to: string, confirmRecentWrites?: boolean, shownHere?: () => boolean) => Promise<RelocationStartResponse>;
  undoRelocation: (journalId: string, projectSlug: string, shownHere?: () => boolean) => Promise<RelocationStartResponse>;
  forgetRelocationBackup: (journalId: string) => Promise<{ ok: boolean; freedBytes?: number }>;
  /** The last finished move that ended at this project's current path (null = none). */
  fetchLastRelocation: (projectSlug: string) => Promise<RelocationRecord | null>;
  fetchUnfinishedRelocations: () => Promise<void>;
  setWatchedRelocation: (relocationId: string | null) => void;
  /** Mounted ONCE in App — `project:relocation-*` events for every browser. */
  subscribeRelocationEvents: () => () => void;
}

type ProjectStore = ProjectState & ProjectActions;

// AbortController for cancellable requests
let createAbortController: AbortController | null = null;
// Path-validation request sequence. The response carries no path, so only the
// LATEST request (and none issued before a clear) may write `pathValidation` —
// a slow answer for an earlier path would otherwise stand in for the current one.
let validateSeq = 0;

// Conversation activity recorded per project (slug → boundary time + card timestamp).
// fetchProjects reconciles against this so a response whose snapshot predates an
// activity event doesn't revert the optimistic card move (same pattern as the
// session store's recentStreamChanges).
const recentProjectActivity = new Map<string, { at: number; lastModified: string }>();

// The newest fetchProjects() call. A call superseded by a newer one drops its own
// response, so it settles with the newest call instead — a caller awaiting the read
// then finds the list in (or the newest read's error), never a read that ended with
// nothing applied (RU-03.2.2 v2 #11).
let newestProjectsFetch: Promise<void> = Promise.resolve();

/**
 * A list answer with the conversation activity that arrived while it was read re-applied — the
 * answer's snapshot predates it and would otherwise revert the card's timestamp and position.
 * Keeps whichever timestamp is fresher, then restores the lastModified-descending order the
 * server sorts by.
 */
function withRecentActivity(projects: ProjectInfo[], fetchStartedAt: number): ProjectInfo[] {
  if (recentProjectActivity.size === 0) return projects;
  let touched = false;
  const reconciled = projects.map((p) => {
    const activity = recentProjectActivity.get(p.projectSlug);
    if (
      activity &&
      activity.at >= fetchStartedAt &&
      new Date(activity.lastModified).getTime() > new Date(p.lastModified).getTime()
    ) {
      touched = true;
      return { ...p, lastModified: activity.lastModified };
    }
    return p;
  });
  if (touched) {
    reconciled.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
  }
  // Prune stale entries after reconciliation
  const now = Date.now();
  for (const [slug, entry] of recentProjectActivity) {
    if (now - entry.at > 10_000) recentProjectActivity.delete(slug);
  }
  return reconciled;
}

// Where this tab stands in the server's list of finished relocations, and the chain its
// reads run on. Tab-lived, not subscription-lived: the app drops the relocation
// subscription on sign-out and takes a new one on sign-in (RU-09.2.1 v2 #15), and a
// position thrown away with the old subscription left a run started here — and finished
// while signed out — "running" for good (RU-09.2.1 v2 verify5 new-A).
let relocationCursor: { epoch: string; after: number } | null = null;
let relocationReads: Promise<void> = Promise.resolve();

/** Test-only: forget the tab's relocation position (a fresh tab). */
export function resetRelocationCursorForTests(): void {
  relocationCursor = null;
  relocationReads = Promise.resolve();
}

/**
 * Silent one-project methodology re-sync after a FAILED install/transition.
 * A transition can fail after disk changed (archive runs before install and a
 * post-archive install failure intentionally preserves the archive instead of
 * rolling back), so the store's methodology may be stale. Deliberately NOT
 * fetchProjects(): that would flash loading state and, on its own failure,
 * promote a global error over the specific toast the caller shows.
 */
function resyncProjectMethodology(
  projectSlug: string,
  set: (fn: (state: ProjectState) => Partial<ProjectState>) => void,
): void {
  void Promise.resolve()
    .then(() => projectsApi.list())
    .then(({ projects }) => {
      const fresh = projects.find((p) => p.projectSlug === projectSlug);
      if (!fresh) return;
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug
            ? {
                ...p,
                methodology: fresh.methodology,
                isBmadProject: fresh.isBmadProject,
                // Story 48.3: copied even when `undefined` — that IS the server
                // saying "only one marker left now". Skipping it conditionally
                // would strand the stale coexistence warning on screen.
                detectedMethodologies: fresh.detectedMethodologies,
                // RU-04.1 #35: same rule — absence means every marker was
                // readable, so a stale "could not read" notice must be dropped.
                unreadableMethodologyMarkers: fresh.unreadableMethodologyMarkers,
              }
            : p,
        ),
      }));
    })
    .catch(() => {
      /* silent — the failure toast already tells the user something went wrong */
    });
}

type StoreSet = (fn: (state: ProjectStore) => Partial<ProjectStore>) => void;
type StoreGet = () => ProjectStore;

const RELOCATED_LOG_LIMIT = 20;

/**
 * Story BS-35: the apply/undo response names the run this browser started. Its
 * socket events may already have arrived (the server starts the move before the
 * response leaves), so an already-finished run is announced here instead — unless a
 * screen still up shows it: `shownHere` is asked now, and a yes marks the run watched in
 * the same update, before the announcement looks (RU-09.2.1 v2 #35 — the dialog used to
 * mark it only after this returned, so a run that finished first was toasted over the
 * dialog's own outcome screen).
 */
function adoptRun(
  relocationId: string,
  kind: RelocationKind,
  projectSlug: string,
  set: StoreSet,
  get: StoreGet,
  shownHere?: () => boolean,
): void {
  const prev = get().relocationRuns[relocationId];
  const watched = shownHere?.() === true;
  set((state) => ({
    relocationRuns: {
      ...state.relocationRuns,
      [relocationId]: { ...(prev ?? { relocationId, kind, projectSlug, status: 'running' }), initiatedHere: true },
    },
    ...(watched ? { watchedRelocationId: relocationId } : {}),
  }));
  if (prev && prev.status !== 'running') announce(relocationId, get);
}

/** Toast the outcome of a run this browser started, unless the dialog is showing it. */
function announce(relocationId: string, get: StoreGet): void {
  const run = get().relocationRuns[relocationId];
  if (!run || !run.initiatedHere || get().watchedRelocationId === relocationId) return;
  if (run.status === 'succeeded' && run.result) {
    toast.success(
      i18n.t(run.kind === 'undo' ? 'relocation.toast.undone' : 'relocation.toast.moved', { ns: 'common', path: run.result.toPath }),
    );
  } else if (run.status === 'failed' && run.failure) {
    toast.error(
      i18n.t(run.kind === 'undo' ? 'relocation.toast.undoFailed' : 'relocation.toast.failed', {
        ns: 'common',
        reason: i18n.t(`relocation.code.${run.failure.code}`, { ns: 'common', defaultValue: run.failure.message, detail: run.failure.message }),
      }),
    );
  }
}

export const useProjectStore = create<ProjectStore>((set, get) => ({
  // State
  projects: [],
  hasListed: false,
  isLoading: false,
  isRefreshing: false,
  error: null,
  listSource: null,
  // Story 3.6 - Project creation state
  isCreating: false,
  createError: null,
  pathValidation: null,
  pathValidationFailed: false,
  isValidating: false,
  // BMad versions (@deprecated)
  bmadVersions: [],
  isFetchingVersions: false,
  // Installable methodologies (Story 43.4)
  methodologyBundles: [],
  isFetchingBundles: false,
  bundlesError: null,
  // Hidden projects
  showHidden: false,
  _fetchVersion: 0,
  // Story BS-35
  relocationRuns: {},
  watchedRelocationId: null,
  unfinishedRelocations: [],
  relocatedLog: [],

  // Actions
  fetchProjects: () => {
    const read = loadProjects();
    newestProjectsFetch = read;
    return read;

    async function loadProjects(): Promise<void> {
      // Only show loading skeleton when there are no cached projects.
      // Otherwise keep stale data visible while revalidating.
      const hasCachedData = get().projects.length > 0;
      // Bump fetch version to discard any in-flight responses from previous calls
      const fetchVersion = get()._fetchVersion + 1;
      set({ isLoading: !hasCachedData, isRefreshing: hasCachedData, error: null, _fetchVersion: fetchVersion });
      const fetchStartedAt = Date.now();
      const current = () => get()._fetchVersion === fetchVersion;
      // Story 66.4 (AC 1, 5): nothing drawn yet — after a wait the stored copy is drawn while
      // this read goes on. Never over a list a real answer drew: a copy is not newer than it.
      const heard: { source?: ReadSource } = {};
      const drawCopy = (copy: { projects: ProjectInfo[] }, source: ReadSource) => {
        if (!current() || get().listSource?.origin === 'server') return;
        set({ projects: withRecentActivity(copy.projects, fetchStartedAt), listSource: source, isLoading: false, isRefreshing: true });
      };
      try {
        const { projects } = await projectsApi.list({
          onSource: (source) => { heard.source = source; },
          ...(!hasCachedData && get().listSource === null ? { onCopy: drawCopy } : {}),
        });
        // Discard stale response if a newer fetch was issued meanwhile — and settle
        // with that newer fetch, so the caller still waits for the list
        if (!current()) return newestProjectsFetch;
        const source: ReadSource = heard.source ?? { origin: 'server', asOf: Date.now() };
        if (source.origin === 'copy') {
          // The service worker answered with its copy — the server was out of reach: the read
          // failed. The copy is drawn only where no real answer drew the list.
          const failed = { error: i18n.t('notification:project.loadError'), isLoading: false, isRefreshing: false };
          if (get().listSource?.origin === 'server') set(failed);
          else set({ ...failed, projects: withRecentActivity(projects, fetchStartedAt), listSource: source });
          return;
        }
        set({ projects: withRecentActivity(projects, fetchStartedAt), listSource: source, hasListed: true, isLoading: false, isRefreshing: false });
      } catch (err) {
        // Discard stale error if a newer fetch was issued meanwhile (settling with it)
        if (!current()) return newestProjectsFetch;
        // The list drawn stays — the page draws the failure over it (Story 66.4 AC 2).
        if (err instanceof ApiError) {
          set({ error: err.message, isLoading: false, isRefreshing: false });
        } else {
          set({ error: i18n.t('notification:project.loadError'), isLoading: false, isRefreshing: false });
        }
      }
    }
  },

  clearError: () => set({ error: null }),

  reconcileMethodology: (projectSlug, methodology) => {
    const listed = get().projects.find((p) => p.projectSlug === projectSlug);
    if (!listed || listed.methodology === methodology) return;
    resyncProjectMethodology(projectSlug, set);
  },

  noteProjectActivity: (projectSlug: string, streamStarted: boolean) => {
    const lastModified = new Date().toISOString();
    // Record before the list lookup — an in-flight fetchProjects reconciles against
    // this even when the project isn't in the (possibly still empty) local list yet.
    recentProjectActivity.set(projectSlug, { at: Date.now(), lastModified });
    const { projects } = get();
    const idx = projects.findIndex((p) => p.projectSlug === projectSlug);
    if (idx === -1) return;
    // Turn start and turn end are both "last activity" — refresh the card timestamp
    // at both boundaries (mirrors the session list behavior).
    const project = { ...projects[idx], lastModified };
    if (streamStarted && idx > 0) {
      set({ projects: [project, ...projects.slice(0, idx), ...projects.slice(idx + 1)] });
    } else {
      const updated = [...projects];
      updated[idx] = project;
      set({ projects: updated });
    }
  },

  deleteProject: async (projectSlug: string, deleteFiles = false) => {
    try {
      const response = await projectsApi.delete(projectSlug, deleteFiles);
      // Remove from local state immediately for instant UI feedback
      set((state) => ({
        projects: state.projects.filter((p) => p.projectSlug !== projectSlug),
      }));
      // RU-09.1.1 v2 #28: the project is gone, but the files it was asked to take are not
      // (all) — a notice, not an error screen, so the user knows a folder is left behind.
      const left = response?.projectFilesLeft;
      if (left) {
        toast.warning(
          left.path
            ? i18n.t('notification:project.deleteFilesLeft', { path: left.path })
            : i18n.t('notification:project.deleteFilesUnresolved'),
          { description: left.error },
        );
      }
      return true;
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.deleteError');
      // Not the global error — that replaces the whole list with the error screen for a
      // refusal (e.g. 409 while a script run is live) that leaves the list as it was.
      toast.error(message);
      return false;
    }
  },

  setupBmad: async (projectSlug: string, bmadVersion?: string) => {
    try {
      await projectsApi.setupBmad(projectSlug, bmadVersion);
      // Update local state immediately for instant UI feedback. Set methodology
      // alongside its derived isBmadProject so the optimistic shape stays coherent
      // before the refetch (Epic 43).
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, methodology: 'bmad', isBmadProject: true } : p,
        ),
      }));
      return { success: true };
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.bmadSetupError');
      // Do NOT set global error — it triggers full-page error screen
      // Return error message so caller can show specific toast
      return { success: false, error: message };
    }
  },

  installMethodology: async (projectSlug: string, methodology: Methodology, version?: string) => {
    try {
      const res = await projectsApi.setupMethodology(projectSlug, methodology, version);
      // Patch from the response DTO — same principle as transitionMethodology
      // below (server truth, not the requested value); methodology + its derived
      // isBmadProject move together (Epic 43, 43.1 invariant).
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug
            ? {
                ...p,
                methodology: res.project.methodology,
                isBmadProject: res.project.isBmadProject,
                // Story 48.3: the server re-enumerates markers AFTER the copy, so
                // this is post-install truth. Assigned even when `undefined`.
                detectedMethodologies: res.project.detectedMethodologies,
                // RU-04.1 #35: post-install marker readability, same rule.
                unreadableMethodologyMarkers: res.project.unreadableMethodologyMarkers,
              }
            : p,
        ),
      }));
      // The install just added `.claude/commands/<brand>` — nudge the slash
      // palette exactly like a transition does (same subtree, same cache).
      invalidateSlashCommandsCache(projectSlug);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, { detail: { projectSlug } }),
        );
      }
      return { success: true };
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.methodologySetupError');
      // The copy can fail midway with the marker already half-present — disk
      // detection may have flipped while the store kept the old value.
      // Silently re-sync this one project; do NOT set global error — caller
      // shows a specific toast.
      resyncProjectMethodology(projectSlug, set);
      return { success: false, error: message };
    }
  },

  transitionMethodology: async (
    projectSlug: string,
    target: Methodology,
    archivePaths: string[],
    version?: string,
  ) => {
    try {
      const res = await projectsApi.transitionMethodology(projectSlug, {
        targetMethodology: target,
        version,
        archivePaths,
      });
      // Patch from the response, not the requested target: the server reports
      // POST-transition disk truth, which can differ from the target when the
      // user kept the outgoing marker in the picker. methodology + its derived
      // isBmadProject move together (43.1 invariant) before the next refetch.
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug
            ? {
                ...p,
                methodology: res.project.methodology,
                isBmadProject: res.project.isBmadProject,
                // Story 48.3: post-transition marker truth. Assigned even when
                // `undefined` — a transition is exactly the operation that DROPS
                // a marker, so a conditional copy would keep warning about a
                // marker the user just archived.
                detectedMethodologies: res.project.detectedMethodologies,
                // RU-04.1 #35: a transition to `none` is exactly when the server
                // reports a marker it could not read — without this the card
                // offers an install and the overview shows a plain none project.
                unreadableMethodologyMarkers: res.project.unreadableMethodologyMarkers,
              }
            : p,
        ),
      }));
      // AC3: the transition moved `.claude/commands/<brand>` in/out, so invalidate
      // the chat slash-palette module cache and broadcast the change (28.5 pattern).
      // The server commandService re-scans disk per request (no server cache) — only
      // the client module cache needs the explicit nudge.
      invalidateSlashCommandsCache(projectSlug);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, { detail: { projectSlug } }),
        );
      }
      return { success: true };
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.transitionError');
      // A transition can fail AFTER disk changed: archive runs before install,
      // and a post-archive install failure intentionally does NOT roll back
      // (the archive is preserved for a re-transition). The store's methodology
      // is stale in that case — silently re-sync this one project. Do NOT set
      // global error — caller shows a specific toast.
      resyncProjectMethodology(projectSlug, set);
      return { success: false, error: message };
    }
  },

  // Story 3.6 - Project creation actions.
  // Overloaded (Story 43.4): boolean 2nd arg → deprecated positional form
  // (path, setupBmad, bmadVersion?); object 2nd arg → opts form.
  createProject: async (
    path: string,
    arg2?: boolean | CreateProjectOptions,
    arg3?: string,
  ): Promise<CreateProjectResponse | null> => {
    // Normalize both call forms into a single CreateProjectRequest.
    const request: CreateProjectRequest =
      typeof arg2 === 'object' && arg2 !== null
        ? { path, ...arg2 }
        : { path, setupBmad: arg2, bmadVersion: arg3 };

    // Create new AbortController for this request
    createAbortController = new AbortController();
    const signal = createAbortController.signal;

    set({ isCreating: true, createError: null });
    try {
      const result = await projectsApi.create(request, { signal });

      // Check if aborted
      if (signal.aborted) {
        return null;
      }

      // Refresh project list
      await get().fetchProjects();

      // The refresh yielded too: a cancel during it must still read as a cancel
      // (no result, so the dialog does not navigate or close a reopened one).
      if (signal.aborted) {
        return null;
      }

      set({ isCreating: false });
      createAbortController = null;
      return result;
    } catch (err) {
      // Don't show error if request was aborted
      if (err instanceof DOMException && err.name === 'AbortError') {
        return null;
      }

      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.createError');
      set({ createError: message, isCreating: false });
      createAbortController = null;
      return null;
    }
  },

  validatePath: async (path: string) => {
    const seq = ++validateSeq;
    set({ isValidating: true });
    try {
      const result = await projectsApi.validatePath(path);
      if (seq === validateSeq) set({ pathValidation: result, pathValidationFailed: false, isValidating: false });
      return result;
    } catch (_err) {
      const errorResult: ValidatePathResponse = {
        valid: false,
        exists: false,
        isProject: false,
        error: i18n.t('notification:project.pathValidationError'),
      };
      if (seq === validateSeq) set({ pathValidation: errorResult, pathValidationFailed: true, isValidating: false });
      return errorResult;
    }
  },

  clearCreateError: () => set({ createError: null }),
  clearPathValidation: () => {
    validateSeq++; // an in-flight answer belongs to the path being cleared away
    set({ pathValidation: null, pathValidationFailed: false, isValidating: false });
  },

  abortCreation: () => {
    if (createAbortController) {
      createAbortController.abort();
      createAbortController = null;
      set({ isCreating: false, createError: i18n.t('notification:project.createCancelled') });
    }
  },

  fetchBmadVersions: async () => {
    set({ isFetchingVersions: true });
    try {
      const { versions } = await projectsApi.bmadVersions();
      set({ bmadVersions: versions, isFetchingVersions: false });
    } catch {
      set({ bmadVersions: [], isFetchingVersions: false });
    }
  },

  fetchMethodologyBundles: async () => {
    set({ isFetchingBundles: true, bundlesError: null });
    try {
      const { bundles } = await projectsApi.methodologyBundles();
      set({ methodologyBundles: bundles, isFetchingBundles: false });
    } catch (err) {
      // Surface the failure instead of swallowing it into an empty list: an
      // empty picker with no error reads as "no methodologies exist" and lets a
      // submit silently create a PLAIN project against the documented
      // "defaults to the first installable methodology" behavior.
      const message =
        err instanceof ApiError ? err.message : i18n.t('methodologyPicker.loadError');
      // Keep any previously loaded list (SWR, same as fetchProjects): the card
      // "Install/Switch methodology" menus and the transition dialog's target
      // list key off methodologyBundles with no error surface of their own, so
      // wiping it on a transient refetch failure (dialog reopen during a server
      // restart) silently degraded them list-wide. bundlesError still tells the
      // pickers that DO render it.
      set({ isFetchingBundles: false, bundlesError: message });
    }
  },

  hideProject: async (projectSlug: string) => {
    // Optimistic update
    set((state) => ({
      projects: state.projects.map((p) =>
        p.projectSlug === projectSlug ? { ...p, hidden: true } : p,
      ),
    }));
    try {
      await projectsApi.updateSettings(projectSlug, { hidden: true });
    } catch {
      // Revert on failure
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, hidden: undefined } : p,
        ),
      }));
    }
  },

  unhideProject: async (projectSlug: string) => {
    // Optimistic update
    set((state) => ({
      projects: state.projects.map((p) =>
        p.projectSlug === projectSlug ? { ...p, hidden: undefined } : p,
      ),
    }));
    try {
      await projectsApi.updateSettings(projectSlug, { hidden: false });
    } catch {
      // Revert on failure
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, hidden: true } : p,
        ),
      }));
    }
  },

  setShowHidden: (show: boolean) => set({ showHidden: show }),

  pinProject: async (projectSlug: string) => {
    // Optimistic update
    set((state) => ({
      projects: state.projects.map((p) =>
        p.projectSlug === projectSlug ? { ...p, pinned: true } : p,
      ),
    }));
    try {
      await projectsApi.updateSettings(projectSlug, { pinned: true });
    } catch {
      // Revert on failure
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, pinned: undefined } : p,
        ),
      }));
    }
  },

  unpinProject: async (projectSlug: string) => {
    // Optimistic update
    set((state) => ({
      projects: state.projects.map((p) =>
        p.projectSlug === projectSlug ? { ...p, pinned: undefined } : p,
      ),
    }));
    try {
      await projectsApi.updateSettings(projectSlug, { pinned: false });
    } catch {
      // Revert on failure
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, pinned: true } : p,
        ),
      }));
    }
  },

  // ── Story BS-35: project relocation ──

  planRelocation: (projectSlug, to) => projectsApi.relocatePlan(projectSlug, to),

  applyRelocation: async (projectSlug, to, confirmRecentWrites, shownHere) => {
    const res = await projectsApi.relocate(projectSlug, to, confirmRecentWrites);
    if (res.started && res.relocationId) adoptRun(res.relocationId, 'apply', projectSlug, set, get, shownHere);
    return res;
  },

  undoRelocation: async (journalId, projectSlug, shownHere) => {
    const res = await projectsApi.undoRelocation(journalId);
    if (res.started && res.relocationId) adoptRun(res.relocationId, 'undo', projectSlug, set, get, shownHere);
    return res;
  },

  forgetRelocationBackup: async (journalId) => {
    try {
      const { freedBytes } = await projectsApi.forgetRelocationBackup(journalId);
      return { ok: true, freedBytes };
    } catch {
      return { ok: false };
    }
  },

  fetchLastRelocation: async (projectSlug) => {
    try {
      const { relocations } = await projectsApi.relocations({ projectSlug });
      return relocations[0] ?? null;
    } catch {
      return null;
    }
  },

  fetchUnfinishedRelocations: async () => {
    try {
      const { relocations } = await projectsApi.relocations({ state: 'unfinished' });
      set({ unfinishedRelocations: relocations });
    } catch {
      // The banner is advisory; a failed read keeps what is shown.
    }
  },

  setWatchedRelocation: (relocationId) => set({ watchedRelocationId: relocationId }),

  subscribeRelocationEvents: () => {
    const socket = getSocket();
    const onProgress = (data: ProjectRelocationProgressEvent) => {
      const prev = get().relocationRuns[data.relocationId];
      set((state) => ({
        relocationRuns: {
          ...state.relocationRuns,
          [data.relocationId]: {
            relocationId: data.relocationId,
            kind: data.kind,
            projectSlug: data.projectSlug,
            status: prev?.status ?? 'running',
            initiatedHere: prev?.initiatedHere ?? false,
            ...(prev?.result ? { result: prev.result } : {}),
            ...(prev?.failure ? { failure: prev.failure } : {}),
            progress: { step: data.step, total: data.total, label: data.label, provider: data.provider, stepKind: data.stepKind, longStep: data.longStep },
          },
        },
      }));
    };
    const onRelocated = (data: ProjectRelocatedEvent) => {
      const prev = get().relocationRuns[data.relocationId];
      set((state) => ({
        relocatedLog: [...state.relocatedLog, data].slice(-RELOCATED_LOG_LIMIT),
        relocationRuns: {
          ...state.relocationRuns,
          [data.relocationId]: {
            ...(prev ?? { relocationId: data.relocationId, kind: data.kind, projectSlug: data.fromSlug, initiatedHere: false }),
            status: 'succeeded',
            result: data,
          },
        },
      }));
      void get().fetchProjects();
      void get().fetchUnfinishedRelocations();
      announce(data.relocationId, get);
    };
    const onFailed = (data: ProjectRelocationFailedEvent) => {
      const prev = get().relocationRuns[data.relocationId];
      set((state) => ({
        relocationRuns: {
          ...state.relocationRuns,
          [data.relocationId]: {
            ...(prev ?? { relocationId: data.relocationId, kind: data.kind, projectSlug: data.projectSlug, initiatedHere: false }),
            status: 'failed',
            failure: data,
          },
        },
      }));
      void get().fetchProjects();
      void get().fetchUnfinishedRelocations();
      announce(data.relocationId, get);
    };
    // SR-D v2 #15: the finish events reach only the sockets connected when they go out. Where
    // this browser stands in the server's list of finished runs is read as the subscription
    // starts — an HTTP read, so it does not wait for a `connect` this subscription may never
    // see (the socket can be connected already). Every connect then replays what finished
    // after it, through the same handlers as a live event — so a screen on a moved project's
    // old address follows it, and a run started here settles. A run already settled (its
    // event arrived live) is not replayed. Reads run one after another, so a connect waits for
    // the starting read. If that read failed (signed out — the read is session-guarded — or
    // unreachable) there is no position: the kept runs may all predate this tab, so the next
    // read only takes the baseline (SR-D v2 verify2 new-1 — replaying them moved a tab that
    // signed in afterwards to wherever a project went earlier that day). The position
    // outlives the subscription (see `relocationCursor`): a tab that was signed in replays,
    // on its next sign-in, what finished while it was signed out.
    const read = async () => {
      const from = relocationCursor;
      try {
        const res = await projectsApi.relocationEvents(from ?? undefined);
        relocationCursor = { epoch: res.epoch, after: res.latest };
        if (!from) return;
        for (const finished of res.events) {
          const seen = get().relocationRuns[finished.event.relocationId];
          if (seen && seen.status !== 'running') continue;
          if (finished.type === 'relocated') onRelocated(finished.event);
          else onFailed(finished.event);
        }
      } catch {
        // Unreachable server: the cursor stays, so the next connect reads the same span.
      }
    };
    const queueRead = () => {
      relocationReads = relocationReads.then(read);
    };
    queueRead();
    const onConnect = queueRead;
    socket.on('connect', onConnect);
    socket.on('project:relocation-progress', onProgress);
    socket.on('project:relocated', onRelocated);
    socket.on('project:relocation-failed', onFailed);
    return () => {
      socket.off('connect', onConnect);
      socket.off('project:relocation-progress', onProgress);
      socket.off('project:relocated', onRelocated);
      socket.off('project:relocation-failed', onFailed);
    };
  },

  subscribeSettingsSync: () => {
    const socket = getSocket();
    const handler = (data: {
      projectSlug: string;
      settings?: { effectiveMethodology?: Methodology; hidden?: boolean; pinned?: boolean };
    }) => {
      const settings = data?.settings;
      if (!settings) return;
      const { projects } = get();
      const idx = projects.findIndex((p) => p.projectSlug === data.projectSlug);
      if (idx === -1) return;
      const current = projects[idx];
      // The broadcast carries every list field the settings file holds — the
      // methodology and the hidden / pinned flags (RU-09.2.1 v2 #7).
      const effective = settings.effectiveMethodology;
      const methodologyChanged =
        !!effective &&
        (current.methodology !== effective || current.isBmadProject !== (effective === 'bmad'));
      const flagsChanged =
        !!current.hidden !== !!settings.hidden || !!current.pinned !== !!settings.pinned;
      if (!methodologyChanged && !flagsChanged) return;
      const updated = [...projects];
      updated[idx] = {
        ...current,
        hidden: settings.hidden,
        pinned: settings.pinned,
        // methodology + derived isBmadProject move together (43.1 invariant).
        ...(methodologyChanged && effective ? { methodology: effective, isBmadProject: effective === 'bmad' } : {}),
      };
      set({ projects: updated });
      if (!methodologyChanged) return;
      // The coexistence warning is not in the broadcast — re-read it like the
      // local install / transition paths do.
      resyncProjectMethodology(data.projectSlug, set);
      // The methodology flip implies `.claude/commands/**` changed on disk —
      // nudge the slash palette exactly like the local install/transition paths.
      invalidateSlashCommandsCache(data.projectSlug);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, { detail: { projectSlug: data.projectSlug } }),
        );
      }
    };
    // SR-D v2 #16: a settings change made while this browser had no socket never arrives —
    // re-read the list it holds (stale cards stay visible meanwhile). No list read yet ⇒ nothing
    // stale: the list screen reads one when it opens. A list read empty is still held (verify11).
    // A read that failed is held too, as the error the list screen shows in place of the list: the
    // first read cut off (a phone left the page while it loaded) stayed an error for good, the
    // server back in reach or not.
    // RU-09.1.1 v2 verify91 new-F: the unfinished moves are re-read with it — which of their
    // names are still projects (the delete dialog's "closes the move" line) and which moves are
    // still open (the banner) can change on another screen while this one has no socket, like
    // the cards do.
    const onReconnect = () => {
      if (!get().hasListed && get().error === null) return;
      void get().fetchProjects();
      void get().fetchUnfinishedRelocations();
    };
    // RU-09.1.1 v2 #29: a project created or deleted on another screen (or by a tool) — the
    // list it holds re-reads, with the same "no list read yet ⇒ nothing stale" condition. A deleted
    // card leaves at once, so a late dashboard status change finds it unlisted.
    // A read that failed is held too, as on reconnect: a first read cut off while the socket
    // stayed up had no other way back (RU-03.2.1 v2 verify51 #49).
    const onListChange = (data: ProjectListChangeEvent) => {
      const { projects, hasListed, error } = get();
      if (!hasListed && error === null) return;
      if (data.change === 'deleted') {
        set({ projects: projects.filter((p) => p.projectSlug !== data.projectSlug) });
      }
      // RU-09.1.1 v2 #80: a delete closed the unfinished moves of the project — their notice goes.
      // Either change also changes which names of a move are still projects, by which the delete
      // dialog tells whether a delete closes it (verify90 new-E).
      void get().fetchUnfinishedRelocations();
      void get().fetchProjects();
    };
    socket.on('project:settings-changed', handler);
    socket.on('project:list-change', onListChange);
    socket.on('connect', onReconnect);
    return () => {
      socket.off('project:settings-changed', handler);
      socket.off('project:list-change', onListChange);
      socket.off('connect', onReconnect);
    };
  },
}));
