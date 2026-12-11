/**
 * Story 29.2: Snippet store for the Harness Workbench "Snippets" panel.
 *
 * Holds the merged card list across `project` / `user` / `bundled` scopes
 * (no dedupe — one card per (scope, name) pair). Editing of the active
 * snippet body happens in `SnippetEditor` with 300ms debounce; this store
 * exposes the load + per-card open + CRUD orchestration the panel needs.
 *
 * Phase-1 scope (story Task 3): no watcher integration. The list is
 * refreshed only via explicit `load()` calls — after a CRUD action, after a
 * conflict-modal resolve, or when the panel mounts.
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import type {
  SnippetCard,
  SnippetCopyRequest,
  SnippetCopyResponse,
  SnippetReadResponse,
  SnippetScope,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';
import {
  copySnippet,
  createSnippet,
  deleteSnippet,
  listSnippets,
  readSnippet,
  updateSnippet,
  type SnippetGeneration,
} from '../services/api/snippetsApi';

export interface SnippetStoreError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

interface ActiveSnippet extends SnippetReadResponse {
  /** Local draft body — may diverge from `content` while the user types. */
  draft: string;
  /** Echoed back so save() / remove() can re-target the same project scope. */
  projectSlug?: string;
}

interface SnippetStoreState {
  cards: SnippetCard[];
  active: ActiveSnippet | null;
  isLoading: boolean;
  isOpening: boolean;
  isSaving: boolean;
  saveAcked: boolean;
  error?: SnippetStoreError;
  lastProjectSlug?: string;

  load(projectSlug?: string): Promise<void>;
  open(card: { scope: SnippetScope; name: string; projectSlug?: string }): Promise<void>;
  closeActive(): void;
  setActiveDraft(content: string): void;
  /** Persist the current `active.draft`; returns the new mtime when successful. */
  save(workingDirectory?: string): Promise<{ ok: true } | { ok: false; error: SnippetStoreError }>;
  /**
   * Take the file a STALE_WRITE conflict reported as the next save's baseline (the conflict
   * modal "overwrite"): its mtime and content version (RU-15.1 v2 #3), so a further outside
   * write after the conflict is still refused. An empty mtime (the file is gone) re-creates it.
   */
  forceOverwriteNext(currentMtime: string, currentVersion?: string): void;
  create(input: {
    scope: 'project' | 'user';
    projectSlug?: string;
    name: string;
    content: string;
    workingDirectory?: string;
  }): Promise<void>;
  remove(input: {
    scope: 'project' | 'user';
    projectSlug?: string;
    name: string;
    expectedMtime?: string;
    /** Content version last read (RU-15.1 v2 #3) — refuses the delete if the body changed since. */
    expectedVersion?: string;
    workingDirectory?: string;
  }): Promise<void>;
  copy(req: SnippetCopyRequest, workingDirectory?: string): Promise<SnippetCopyResponse>;
  reset(): void;
}

function toError(err: unknown): SnippetStoreError {
  if (err instanceof ApiError) {
    return {
      code: err.code,
      message: err.message,
      details: (err.details as Record<string, unknown> | undefined) ?? undefined,
    };
  }
  return { code: 'UNKNOWN_ERROR', message: err instanceof Error ? err.message : String(err) };
}

/** Same snippet file? (scope + name + the project it belongs to) */
function sameSnippet(
  a: { scope: SnippetScope; name: string; projectSlug?: string } | null,
  b: { scope: SnippetScope; name: string; projectSlug?: string },
): boolean {
  return !!a && a.scope === b.scope && a.name === b.name && a.projectSlug === b.projectSlug;
}

/**
 * Bumped by every open and close: a read answered after a newer open (or a close) is for a
 * snippet the editor no longer shows and must not become the active one.
 */
let openSeq = 0;
/** Saves started and not finished yet — the saving cue is on while any is. */
let savesRunning = 0;
/**
 * The write on the wire per snippet file, resolving to the file generation it produced (mtime
 * and content version — undefined when it failed). Saves of one snippet run one at a time and
 * the next carries that generation — two saves sent on the same one would make the second meet
 * the first as an outside change.
 */
const inFlight = new Map<string, Promise<SnippetGeneration | undefined>>();

async function serializeWrite(
  key: string,
  write: (prev: SnippetGeneration | undefined) => Promise<SnippetGeneration | undefined>,
): Promise<SnippetGeneration | undefined> {
  let prevGeneration: SnippetGeneration | undefined;
  for (let prev = inFlight.get(key); prev; prev = inFlight.get(key)) {
    prevGeneration = await prev.catch(() => undefined);
    if (inFlight.get(key) === prev) inFlight.delete(key);
  }
  const p = write(prevGeneration);
  inFlight.set(key, p);
  try {
    return await p;
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key);
  }
}

export const useSnippetStore = create<SnippetStoreState>((set, get) => ({
  cards: [],
  active: null,
  isLoading: false,
  isOpening: false,
  isSaving: false,
  saveAcked: false,

  async load(projectSlug?: string) {
    const state = get();
    const isWarm = state.lastProjectSlug === projectSlug && !state.error;
    if (isWarm) {
      set({ error: undefined, lastProjectSlug: projectSlug });
    } else {
      set({
        cards: [],
        isLoading: true,
        error: undefined,
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res = await listSnippets(projectSlug);
      set({ cards: res.snippets, isLoading: false });
    } catch (err) {
      set({ isLoading: false, error: toError(err) });
    }
  },

  async open(card) {
    const seq = ++openSeq;
    set({ isOpening: true, error: undefined, saveAcked: false });
    try {
      const res = await readSnippet({
        scope: card.scope,
        name: card.name,
        projectSlug: card.projectSlug,
      });
      if (seq !== openSeq) return;
      set({
        active: { ...res, draft: res.content, projectSlug: card.projectSlug },
        isOpening: false,
      });
    } catch (err) {
      if (seq !== openSeq) return;
      set({ isOpening: false, error: toError(err) });
    }
  },

  closeActive() {
    openSeq++;
    set({ active: null, isOpening: false, saveAcked: false });
  },

  setActiveDraft(content: string) {
    const cur = get().active;
    if (!cur) return;
    set({ active: { ...cur, draft: content }, saveAcked: false });
  },

  async save(workingDirectory?: string) {
    const cur = get().active;
    if (!cur) return { ok: false as const, error: { code: 'NO_ACTIVE', message: 'No active snippet' } };
    if (cur.scope === 'bundled') {
      // Defensive — UI should not let you call save on a bundled snippet.
      return {
        ok: false as const,
        error: { code: 'HARNESS_BUNDLED_READONLY', message: 'bundled snippets are read-only' },
      };
    }
    // The snippet and its text are taken now: by the time the write runs (after one still on the
    // wire) the editor may show another snippet, or none.
    const target = { scope: cur.scope, name: cur.name, projectSlug: cur.projectSlug };
    const draft = cur.draft;
    const snapshot: SnippetGeneration = { mtime: cur.mtime, version: cur.version };
    savesRunning++;
    set({ isSaving: true, error: undefined });
    let failure: SnippetStoreError | undefined;
    await serializeWrite(`${cur.scope}:${cur.projectSlug ?? ''}:${cur.name}`, async (prev) => {
      try {
        const res = await updateSnippet(
          target,
          draft,
          prev ?? snapshot,
          workingDirectory ? { workingDirectory } : undefined,
        );
        set((s) =>
          sameSnippet(s.active, target)
            ? {
                // Text typed during the round trip is not on disk yet (its own save follows).
                saveAcked: s.active!.draft === draft,
                active: { ...s.active!, content: draft, mtime: res.mtime, version: res.version },
              }
            : {},
        );
        return { mtime: res.mtime, version: res.version };
      } catch (err) {
        failure = toError(err);
        return undefined;
      }
    });
    savesRunning--;
    set({ isSaving: savesRunning > 0 });
    if (failure) {
      if (sameSnippet(get().active, target)) {
        set({ error: failure });
      } else {
        // Closed before its save failed: the editor that would show it is gone.
        toast.error(i18n.t('settings:harness.lateSaveFailed', { file: `%${target.name}%`, message: failure.message }));
      }
      return { ok: false as const, error: failure };
    }
    // Refresh the card list so the preview / mtime stays in sync.
    await get().load(get().lastProjectSlug);
    return { ok: true as const };
  },

  forceOverwriteNext(currentMtime: string, currentVersion?: string) {
    set((s) =>
      s.active ? { active: { ...s.active, mtime: currentMtime, version: currentVersion }, error: undefined } : s,
    );
  },

  async create(input) {
    set({ error: undefined });
    try {
      await createSnippet(
        { scope: input.scope, projectSlug: input.projectSlug, name: input.name },
        input.content,
        input.workingDirectory ? { workingDirectory: input.workingDirectory } : undefined,
      );
      await get().load(get().lastProjectSlug);
    } catch (err) {
      set({ error: toError(err) });
      throw err;
    }
  },

  async remove(input) {
    set({ error: undefined });
    try {
      await deleteSnippet(
        { scope: input.scope, projectSlug: input.projectSlug, name: input.name },
        { mtime: input.expectedMtime, version: input.expectedVersion },
        input.workingDirectory ? { workingDirectory: input.workingDirectory } : undefined,
      );
      // If the deleted snippet was active, drop it.
      const cur = get().active;
      if (
        cur &&
        cur.scope === input.scope &&
        cur.name === input.name &&
        cur.projectSlug === input.projectSlug
      ) {
        set({ active: null });
      }
      await get().load(get().lastProjectSlug);
    } catch (err) {
      set({ error: toError(err) });
      throw err;
    }
  },

  async copy(req, workingDirectory) {
    set({ error: undefined });
    try {
      const res = await copySnippet(
        req,
        workingDirectory ? { workingDirectory } : undefined,
      );
      await get().load(get().lastProjectSlug);
      return res;
    } catch (err) {
      set({ error: toError(err) });
      throw err;
    }
  },

  reset() {
    openSeq++;
    set({
      cards: [],
      active: null,
      isLoading: false,
      isOpening: false,
      isSaving: false,
      saveAcked: false,
      error: undefined,
      lastProjectSlug: undefined,
    });
  },
}));
