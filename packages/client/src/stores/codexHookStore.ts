/**
 * Story BS-40: Codex hook state for the hook panel's Codex side.
 *
 * Read on demand only (tab open · window focus · after a write · refresh) —
 * each read starts a short-lived Codex app-server, so the workbench does not
 * prefetch it. Writes return the fresh state, which replaces the cached one;
 * a failed write leaves the cached state untouched and hands the error back.
 */

import { create } from 'zustand';
import type { CodexHookState } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import {
  approveCodexHook,
  fetchCodexHookState,
  revokeCodexHook,
  trustCodexProject,
} from '../services/api/codexHooksApi';

export type CodexHookWriteResult =
  | { ok: true; state: CodexHookState }
  | { ok: false; code: string; message: string; details?: unknown };

interface CodexHookStoreState {
  projectSlug?: string;
  state: CodexHookState | null;
  isLoading: boolean;
  /** The request itself failed (network / project unresolved) — not a Codex availability. */
  loadError?: string;
  /** Key (or 'trust') of the write in flight. */
  pending: string | null;

  load(projectSlug: string): Promise<void>;
  approve(projectSlug: string, key: string, expectedHash: string): Promise<CodexHookWriteResult>;
  revoke(projectSlug: string, key: string): Promise<CodexHookWriteResult>;
  trustProject(projectSlug: string, trustTarget: string): Promise<CodexHookWriteResult>;
  reset(): void;
}

const INITIAL = { projectSlug: undefined, state: null, isLoading: false, loadError: undefined, pending: null };

export const useCodexHookStore = create<CodexHookStoreState>((set, get) => {
  // A read answers for the moment it started: a write that lands after it began, or a
  // newer read, makes its answer stale — it would put the pre-approval state back on
  // screen (RU-11.1.2 #20).
  let loadSeq = 0;
  let stateVersion = 0;

  async function write(
    projectSlug: string,
    pending: string,
    run: () => Promise<CodexHookState>,
  ): Promise<CodexHookWriteResult> {
    set({ pending });
    try {
      const state = await run();
      stateVersion += 1;
      if (get().projectSlug === projectSlug) set({ state });
      return { ok: true, state };
    } catch (error) {
      if (error instanceof ApiError) return { ok: false, code: error.code, message: error.message, details: error.details };
      return { ok: false, code: 'UNKNOWN_ERROR', message: error instanceof Error ? error.message : String(error) };
    } finally {
      set({ pending: null });
    }
  }

  return {
    ...INITIAL,

    async load(projectSlug) {
      // A different project starts blank — never show another project's hooks.
      if (get().projectSlug !== projectSlug) set({ ...INITIAL, projectSlug });
      set({ isLoading: true, loadError: undefined });
      const seq = ++loadSeq;
      const versionAtStart = stateVersion;
      try {
        const state = await fetchCodexHookState(projectSlug);
        if (get().projectSlug !== projectSlug || seq !== loadSeq) return;
        set(versionAtStart === stateVersion ? { state, isLoading: false } : { isLoading: false });
      } catch (error) {
        if (get().projectSlug === projectSlug && seq === loadSeq) {
          set({ isLoading: false, loadError: error instanceof Error ? error.message : String(error) });
        }
      }
    },

    approve: (projectSlug, key, expectedHash) => write(projectSlug, key, () => approveCodexHook(projectSlug, key, expectedHash)),
    revoke: (projectSlug, key) => write(projectSlug, key, () => revokeCodexHook(projectSlug, key)),
    trustProject: (projectSlug, trustTarget) => write(projectSlug, 'trust', () => trustCodexProject(projectSlug, trustTarget)),

    reset() {
      set(INITIAL);
    },
  };
});
