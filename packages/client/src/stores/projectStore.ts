/**
 * Project Store - Zustand store for project list state
 * [Source: Story 3.2 - Task 2]
 * [Extended: Story 3.6 - Task 5: Project creation state]
 */

import { create } from 'zustand';
import type {
  ProjectInfo,
  CreateProjectResponse,
  ValidatePathResponse,
} from '@hammoc/shared';
import { projectsApi } from '../services/api/projects';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';

interface ProjectState {
  projects: ProjectInfo[];
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  // Story 3.6 - Project creation state
  isCreating: boolean;
  createError: string | null;
  pathValidation: ValidatePathResponse | null;
  isValidating: boolean;
  // BMad versions
  bmadVersions: string[];
  isFetchingVersions: boolean;
  // Hidden projects (server-based via .hammoc/settings.json)
  showHidden: boolean;
  /** @internal monotonic counter to discard stale fetchProjects responses */
  _fetchVersion: number;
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
  setupBmad: (projectSlug: string, bmadVersion?: string) => Promise<{ success: boolean; error?: string }>;
  // Story 3.6 - Project creation actions
  createProject: (path: string, setupBmad: boolean, bmadVersion?: string) => Promise<CreateProjectResponse | null>;
  validatePath: (path: string) => Promise<ValidatePathResponse>;
  clearCreateError: () => void;
  clearPathValidation: () => void;
  abortCreation: () => void;
  fetchBmadVersions: () => Promise<void>;
  // Hidden projects (server-based)
  hideProject: (projectSlug: string) => Promise<void>;
  unhideProject: (projectSlug: string) => Promise<void>;
  setShowHidden: (show: boolean) => void;
}

type ProjectStore = ProjectState & ProjectActions;

// AbortController for cancellable requests
let createAbortController: AbortController | null = null;

// Conversation activity recorded per project (slug → boundary time + card timestamp).
// fetchProjects reconciles against this so a response whose snapshot predates an
// activity event doesn't revert the optimistic card move (same pattern as the
// session store's recentStreamChanges).
const recentProjectActivity = new Map<string, { at: number; lastModified: string }>();

export const useProjectStore = create<ProjectStore>((set, get) => ({
  // State
  projects: [],
  isLoading: false,
  isRefreshing: false,
  error: null,
  // Story 3.6 - Project creation state
  isCreating: false,
  createError: null,
  pathValidation: null,
  isValidating: false,
  // BMad versions
  bmadVersions: [],
  isFetchingVersions: false,
  // Hidden projects
  showHidden: false,
  _fetchVersion: 0,

  // Actions
  fetchProjects: async () => {
    // Only show loading skeleton when there are no cached projects.
    // Otherwise keep stale data visible while revalidating.
    const hasCachedData = get().projects.length > 0;
    // Bump fetch version to discard any in-flight responses from previous calls
    const fetchVersion = get()._fetchVersion + 1;
    set({ isLoading: !hasCachedData, isRefreshing: hasCachedData, error: null, _fetchVersion: fetchVersion });
    const fetchStartedAt = Date.now();
    try {
      const { projects } = await projectsApi.list();
      // Discard stale response if a newer fetch was issued meanwhile
      if (get()._fetchVersion !== fetchVersion) return;
      // Re-apply conversation activity that arrived while this fetch was in flight —
      // the response snapshot predates it and would otherwise revert the card's
      // timestamp and position. Keep whichever timestamp is fresher, then restore
      // the lastModified-descending order the server sorts by.
      let reconciled = projects;
      if (recentProjectActivity.size > 0) {
        let touched = false;
        reconciled = projects.map((p) => {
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
      }
      set({ projects: reconciled, isLoading: false, isRefreshing: false });
    } catch (err) {
      // Discard stale error if a newer fetch was issued meanwhile
      if (get()._fetchVersion !== fetchVersion) return;
      if (err instanceof ApiError) {
        set({ error: err.message, isLoading: false, isRefreshing: false });
      } else {
        set({ error: i18n.t('notification:project.loadError'), isLoading: false, isRefreshing: false });
      }
    }
  },

  clearError: () => set({ error: null }),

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
      await projectsApi.delete(projectSlug, deleteFiles);
      // Remove from local state immediately for instant UI feedback
      set((state) => ({
        projects: state.projects.filter((p) => p.projectSlug !== projectSlug),
      }));
      return true;
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : i18n.t('notification:project.deleteError');
      set({ error: message });
      return false;
    }
  },

  setupBmad: async (projectSlug: string, bmadVersion?: string) => {
    try {
      await projectsApi.setupBmad(projectSlug, bmadVersion);
      // Update local state immediately for instant UI feedback
      set((state) => ({
        projects: state.projects.map((p) =>
          p.projectSlug === projectSlug ? { ...p, isBmadProject: true } : p,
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

  // Story 3.6 - Project creation actions
  createProject: async (path: string, setupBmad: boolean, bmadVersion?: string) => {
    // Create new AbortController for this request
    createAbortController = new AbortController();
    const signal = createAbortController.signal;

    set({ isCreating: true, createError: null });
    try {
      const result = await projectsApi.create({ path, setupBmad, bmadVersion }, { signal });

      // Check if aborted
      if (signal.aborted) {
        return null;
      }

      // Refresh project list
      await get().fetchProjects();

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
    set({ isValidating: true });
    try {
      const result = await projectsApi.validatePath(path);
      set({ pathValidation: result, isValidating: false });
      return result;
    } catch (_err) {
      const errorResult: ValidatePathResponse = {
        valid: false,
        exists: false,
        isProject: false,
        error: i18n.t('notification:project.pathValidationError'),
      };
      set({ pathValidation: errorResult, isValidating: false });
      return errorResult;
    }
  },

  clearCreateError: () => set({ createError: null }),
  clearPathValidation: () => set({ pathValidation: null }),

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
}));
