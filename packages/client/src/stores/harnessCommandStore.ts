/**
 * Story 28.5: Harness slash-command store.
 *
 * Holds the merged tree of slash-command cards for the Harness Workbench
 * "Commands" panel and the palette-visible count. Editing happens directly in
 * `CommandEditor` (300ms debounce); the store is only responsible for list
 * state, copy / directory-copy orchestration, and dispatching the
 * `hammoc:slashCommandsChanged` event so the chat slash palette stays in sync
 * (AC2 — see `useSlashCommands.invalidateSlashCommandsCache`).
 */

import { create } from 'zustand';
import type {
  HarnessCommandCard,
  HarnessCommandCopyRequest,
  HarnessCommandCopyResponse,
  HarnessCommandDirectoryCopyRequest,
  HarnessCommandDirectoryCopyResponse,
  HarnessCommandListResponse,
  HarnessCommandMalformedEntry,
  HarnessExternalChangeEvent,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import {
  copyCommand,
  copyCommandDirectory,
  listCommands,
} from '../services/api/harnessCommandsApi';
import {
  invalidateSlashCommandsCache,
  SLASH_COMMANDS_CHANGED_EVENT,
} from '../hooks/useSlashCommands';

interface HarnessCommandStoreState {
  cards: HarnessCommandCard[];
  malformed: HarnessCommandMalformedEntry[];
  paletteVisibleCount: number;
  lastProjectSlug?: string;
  /**
   * True while the list on screen came from a successful read for `lastProjectSlug`.
   * A cold read (first, project change, reset) clears it with the list; a failed warm
   * read keeps it, since the earlier list stays (RU-11.1.1 v2 verify33 new-A). An empty
   * list that was not read is "unknown", not "none".
   */
  loaded: boolean;
  isLoading: boolean;
  error?: { code: string; message: string; details?: Record<string, unknown> };

  load(projectSlug?: string): Promise<void>;
  /** Copies and reloads; a failure is thrown to the caller, which decides where it shows. */
  copy(req: HarnessCommandCopyRequest): Promise<HarnessCommandCopyResponse>;
  copyDirectory(
    req: HarnessCommandDirectoryCopyRequest,
  ): Promise<HarnessCommandDirectoryCopyResponse>;
  /** Components call this after `createCommand`/`updateCommand`/`deleteCommand` succeeds. */
  notifySlashCommandsChanged(): void;
  /**
   * Shows a copy failure under the list. Only the panel knows whether a dialog asked for
   * the attempt — a failure there stays in that dialog (RU-11.1.1 v2 verify21 new-B).
   */
  reportCopyFailure(err: unknown): void;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  reset(): void;
}

const TRACKED_FILE_PATTERNS: RegExp[] = [/^commands\/.*\.md$/];

function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return TRACKED_FILE_PATTERNS.some((re) => re.test(normalized));
}

function emitSlashCommandsChanged(projectSlug?: string): void {
  invalidateSlashCommandsCache(projectSlug);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(SLASH_COMMANDS_CHANGED_EVENT, { detail: { projectSlug } }),
    );
  }
}

/**
 * Bumped by every `load` and `reset` — an answer for an older request (another
 * project, or a read overtaken by a newer one) is dropped (RU-11.1.1 v2 #13).
 */
let loadSeq = 0;

export const useHarnessCommandStore = create<HarnessCommandStoreState>((set, get) => ({
  cards: [],
  malformed: [],
  paletteVisibleCount: 0,
  loaded: false,
  isLoading: false,

  async load(projectSlug?: string) {
    const seq = ++loadSeq;
    // Stale-while-revalidate: keep cached tree on screen when re-entering the
    // panel for the same project; only show the loading skeleton on first load,
    // project change, or recovery from a failed first read.
    const state = get();
    // Warm only when the list on screen was read for this project — an error left by a
    // copy or a failed warm read does not wipe a good list (RU-11.1.1 v2 verify33 new-A).
    const isWarmCache = state.lastProjectSlug === projectSlug && state.loaded;
    if (isWarmCache) {
      set({ error: undefined, lastProjectSlug: projectSlug });
    } else {
      set({
        cards: [],
        malformed: [],
        paletteVisibleCount: 0,
        loaded: false,
        isLoading: true,
        error: undefined,
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res: HarnessCommandListResponse = await listCommands(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cards: res.cards,
        malformed: res.malformed,
        paletteVisibleCount: res.paletteVisibleCount,
        loaded: true,
        isLoading: false,
      });
      // Sync the chat slash palette so external workbench loads (e.g. the user
      // came back to a tab after editing files in their IDE) trigger a refetch.
      emitSlashCommandsChanged(projectSlug);
    } catch (err) {
      if (seq !== loadSeq) return;
      set({
        isLoading: false,
        error: {
          code: toErrorCode(err),
          message: toErrorMessage(err),
          details: toErrorDetails(err),
        },
      });
    }
  },

  async copy(req: HarnessCommandCopyRequest): Promise<HarnessCommandCopyResponse> {
    set({ error: undefined });
    // A failure is not recorded here: a secret question opens the panel's dialog (RU-11.1.1
    // v2 #23), and a refusal of a dialog's answer shows in that dialog (verify21 new-B).
    const res = await copyCommand(req);
    const slug = get().lastProjectSlug;
    await get().load(slug);
    emitSlashCommandsChanged(slug);
    return res;
  },

  reportCopyFailure(err: unknown) {
    set({
      error: {
        code: toErrorCode(err),
        message: toErrorMessage(err),
        details: toErrorDetails(err),
      },
    });
  },

  async copyDirectory(
    req: HarnessCommandDirectoryCopyRequest,
  ): Promise<HarnessCommandDirectoryCopyResponse> {
    set({ error: undefined });
    try {
      const res = await copyCommandDirectory(req);
      const slug = get().lastProjectSlug;
      await get().load(slug);
      emitSlashCommandsChanged(slug);
      return res;
    } catch (err) {
      set({
        error: {
          code: toErrorCode(err),
          message: toErrorMessage(err),
          details: toErrorDetails(err),
        },
      });
      throw err;
    }
  },

  notifySlashCommandsChanged() {
    emitSlashCommandsChanged(get().lastProjectSlug);
  },

  handleExternalChange(payload: HarnessExternalChangeEvent) {
    if (payload.scope !== 'user' && payload.scope !== 'project') return;
    if (!pathMatchesTrackedFile(payload.path)) return;
    void (async () => {
      const slug = get().lastProjectSlug;
      await get().load(slug);
      // load() already dispatches; emit here is redundant but keeps the
      // flow explicit for readers — guard rails for the Slash Palette
      // Integration AC2(d) "external change → palette also refreshes".
    })();
  },

  reset() {
    loadSeq += 1;
    set({
      cards: [],
      malformed: [],
      paletteVisibleCount: 0,
      loaded: false,
      lastProjectSlug: undefined,
      isLoading: false,
      error: undefined,
    });
  },
}));

function toErrorCode(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  return 'UNKNOWN_ERROR';
}

function toErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function toErrorDetails(err: unknown): Record<string, unknown> | undefined {
  if (err instanceof ApiError && err.details) {
    return err.details as Record<string, unknown>;
  }
  return undefined;
}
