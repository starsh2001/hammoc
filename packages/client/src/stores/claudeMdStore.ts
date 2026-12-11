/**
 * Story 29.1: Two-column CLAUDE.md store.
 *
 * Holds the user-scope and project-scope CLAUDE.md content side by side. Both
 * columns share one store so the copy actions (AC3) — which read one column
 * and write the other — can run as plain method calls without prop drilling.
 *
 * Differences from the Epic 28 stores:
 *   - no card list; each scope is a single document
 *   - `exists` flag drives the empty-state CTA (AC4)
 *   - `staleBanner` carries fresh-from-disk content the user may opt into
 *     instead of overwriting
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import {
  appendMarkdownSections,
  splitMarkdownByH2,
  type HarnessExternalChangeEvent,
  type HarnessScope,
  type MarkdownH2Section,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';
import {
  createClaudeMd,
  readClaudeMd,
  writeClaudeMd,
  type ClaudeMdGeneration,
} from '../services/api/claudeMdApi';

interface ColumnError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ClaudeMdStaleBanner {
  /** Content currently on disk — used by `applyReload`. */
  freshContent: string;
  /** Mtime currently on disk — used by `applyOverwrite` to bypass STALE_WRITE. */
  freshMtime: string;
  /** Content version of `freshContent` (RU-15.1 v2 #3) — the overwrite sends it beside `freshMtime`. */
  freshVersion?: string;
  /** The file was deleted on disk: reload empties the column, overwrite creates the file again. */
  deleted?: boolean;
}

export interface ClaudeMdColumnState {
  /** Current draft content (may diverge from `mtime`-stamped disk content while editing). */
  content: string;
  /**
   * Text of the disk file at `mtime` / `version` — what was last read from it or written to it
   * (RU-11.2 v2 #36). The draft holds an unsaved edit exactly when it differs from this; the disk
   * content an outside change brings says nothing about that. Empty when `!exists`.
   */
  savedContent: string;
  /** ISO mtime of the on-disk file last successfully read or written. Empty when `!exists`. */
  mtime: string;
  /**
   * Content version of that same file (RU-15.1 v2 #3) — sent beside `mtime` so a save is refused
   * when the content changed even though the mtime did not (coarse-mtime volume). Absent when
   * `!exists` or the server sent none.
   */
  version?: string;
  /** False when the disk file does not yet exist — drives the AC4 empty-state CTA. */
  exists: boolean;
  /**
   * Resolved absolute path of the file on disk. Populated from the read response —
   * the `exists: false` answer carries it too — so the empty-state "Create CLAUDE.md?"
   * confirm dialog can display the canonical location even before the file exists
   * (AC4.c). Empty string when the server has not yet been queried.
   */
  absolutePath: string;
  isLoading: boolean;
  /** True briefly after a successful save so the panel can flash the "Saved" indicator. */
  saveAcked: boolean;
  /** Set when an external change is detected and a save was rejected for staleness. */
  staleBanner: ClaudeMdStaleBanner | null;
  error?: ColumnError;
}

const EMPTY_COLUMN: ClaudeMdColumnState = {
  content: '',
  savedContent: '',
  mtime: '',
  exists: false,
  absolutePath: '',
  isLoading: false,
  saveAcked: false,
  staleBanner: null,
};

interface ClaudeMdStoreState {
  user: ClaudeMdColumnState;
  project: ClaudeMdColumnState;
  /** Tracked so cross-store callers (HarnessWorkbenchSection prefetch) reset on slug change. */
  lastProjectSlug?: string;

  load(scope: HarnessScope, projectSlug?: string): Promise<void>;
  setDraft(scope: HarnessScope, content: string): void;
  save(scope: HarnessScope, projectSlug?: string): Promise<void>;
  create(scope: HarnessScope, projectSlug?: string): Promise<void>;
  /** AC2 reload — accept disk content and discard the local draft. */
  applyReload(scope: HarnessScope): void;
  /** AC2 overwrite — keep the local draft and bypass STALE_WRITE on the next save. */
  applyOverwrite(scope: HarnessScope, projectSlug?: string): Promise<void>;
  /** AC3 copy: append H2 sections from source to target (server-side round trip). */
  copyAppendSections(
    direction: 'toUser' | 'toProject',
    sections: MarkdownH2Section[],
    projectSlug: string,
  ): Promise<void>;
  /** AC3 copy: overwrite target with full source content. */
  copyOverwrite(
    direction: 'toUser' | 'toProject',
    projectSlug: string,
  ): Promise<void>;
  handleExternalChange(payload: HarnessExternalChangeEvent, projectSlug?: string): void;
  reset(): void;
}

function toColumnError(err: unknown): ColumnError {
  if (err instanceof ApiError) {
    return {
      code: err.code,
      message: err.message,
      details: err.details as Record<string, unknown> | undefined,
    };
  }
  return { code: 'UNKNOWN_ERROR', message: err instanceof Error ? err.message : String(err) };
}

function applyColumnPatch(
  state: ClaudeMdStoreState,
  scope: HarnessScope,
  patch: Partial<ClaudeMdColumnState>,
): Pick<ClaudeMdStoreState, 'user' | 'project'> {
  return scope === 'user'
    ? { user: { ...state.user, ...patch }, project: state.project }
    : { user: state.user, project: { ...state.project, ...patch } };
}

/**
 * AC2 (b) — does the watcher payload describe one of the two CLAUDE.md files?
 *   user      scope, path === 'CLAUDE.md'        → user column
 *   project   scope, path === '../CLAUDE.md'      → project column
 *                                                   (path prefix `../` distinguishes
 *                                                   it from the inner-`.claude/` sibling
 *                                                   that would also normalize to 'CLAUDE.md')
 */
function matchesClaudeMd(
  payload: HarnessExternalChangeEvent,
  projectSlug?: string,
): HarnessScope | null {
  if (payload.scope === 'user' && payload.path === 'CLAUDE.md') return 'user';
  if (
    payload.scope === 'project' &&
    payload.path === '../CLAUDE.md' &&
    (!projectSlug || payload.projectSlug === projectSlug)
  ) {
    return 'project';
  }
  return null;
}

/** Does the column hold text the user has not saved? Without a file there is no editor to type in. */
function hasUnsavedEdits(col: ClaudeMdColumnState): boolean {
  return col.exists && col.content !== col.savedContent;
}

/**
 * Does the column still show this file? The project column is replaced when another project
 * loads into it, so a write for the project shown before must neither read nor patch it.
 */
function showsFile(state: ClaudeMdStoreState, scope: HarnessScope, projectSlug?: string): boolean {
  return scope === 'user' || state.lastProjectSlug === undefined || state.lastProjectSlug === projectSlug;
}

/**
 * The write on the wire per file (`user`, `project:<slug>`), resolving to the file generation
 * (mtime + content version) it produced (undefined when it failed). Writes to one file run one at
 * a time and the next one carries that generation — two saves sent on the same one would make the
 * second meet the first as an outside change.
 */
const inFlight = new Map<string, Promise<ClaudeMdGeneration | undefined>>();

function fileKey(scope: HarnessScope, projectSlug?: string): string {
  return scope === 'user' ? 'user' : `project:${projectSlug ?? ''}`;
}

/** Run `write` once the write on the wire to the same file is done; it gets that write's generation. */
async function serializeWrite(
  key: string,
  write: (prev: ClaudeMdGeneration | undefined) => Promise<ClaudeMdGeneration | undefined>,
): Promise<ClaudeMdGeneration | undefined> {
  let prevGen: ClaudeMdGeneration | undefined;
  for (let prev = inFlight.get(key); prev; prev = inFlight.get(key)) {
    prevGen = await prev.catch(() => undefined);
    if (inFlight.get(key) === prev) inFlight.delete(key);
  }
  const p = write(prevGen);
  inFlight.set(key, p);
  try {
    return await p;
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key);
  }
}

export const useClaudeMdStore = create<ClaudeMdStoreState>((set, get) => {
  /**
   * Save the column's text. The text and target file are taken now — by the time the write runs
   * (after one still on the wire) the column may show another project. `unguarded` writes
   * without an mtime: only for re-creating a file the user chose to keep after it was deleted.
   */
  async function saveColumn(
    scope: HarnessScope,
    projectSlug: string | undefined,
    opts: { unguarded?: boolean } = {},
  ): Promise<void> {
    if (!showsFile(get(), scope, projectSlug)) return;
    const col = get()[scope];
    // No file to save into (deleted under a pending save): only the empty-state CTA or an
    // explicit overwrite creates one.
    if (!col.exists && !opts.unguarded) return;
    const content = col.content;
    const snapshot: ClaudeMdGeneration = { mtime: col.mtime, version: col.version };
    set((s) => applyColumnPatch(s, scope, { error: undefined, saveAcked: false }));
    await serializeWrite(fileKey(scope, projectSlug), async (prevGen) => {
      const expected = opts.unguarded ? undefined : prevGen ?? snapshot;
      try {
        const res = await writeClaudeMd({ scope, projectSlug }, content, expected);
        if (showsFile(get(), scope, projectSlug)) {
          set((s) => applyColumnPatch(s, scope, {
            mtime: res.mtime,
            version: res.version,
            savedContent: content,
            exists: true,
            staleBanner: null,
            // Text typed during the round trip is not on disk yet (its own save follows).
            saveAcked: s[scope].content === content,
          }));
        }
        return { mtime: res.mtime, version: res.version };
      } catch (err) {
        if (!showsFile(get(), scope, projectSlug)) {
          toast.error(i18n.t('settings:harness.lateSaveFailed', {
            file: 'CLAUDE.md',
            message: toColumnError(err).message,
          }));
          return undefined;
        }
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // Re-read the disk version so the user can choose between
          // reload (apply disk) or overwrite (keep draft, bypass guard).
          try {
            const fresh = await readClaudeMd({ scope, projectSlug });
            set((s) => applyColumnPatch(s, scope, {
              staleBanner: fresh.exists
                ? { freshContent: fresh.content ?? '', freshMtime: fresh.mtime, freshVersion: fresh.version }
                : { freshContent: '', freshMtime: '', deleted: true },
              error: undefined,
            }));
          } catch {
            // If even the re-read fails, fall through to error display.
            set((s) => applyColumnPatch(s, scope, { error: toColumnError(err) }));
          }
          return undefined;
        }
        set((s) => applyColumnPatch(s, scope, { error: toColumnError(err) }));
        return undefined;
      }
    });
  }

  /**
   * Copy `content` into the target column's file. The column shows it at once; when the write
   * fails it goes back to what the file holds — a retry must not stack the copy on itself.
   */
  async function copyInto(targetScope: HarnessScope, targetSlug: string | undefined, content: string): Promise<void> {
    const target = get()[targetScope];
    set((s) => applyColumnPatch(s, targetScope, { content, error: undefined }));
    let failure: unknown;
    await serializeWrite(fileKey(targetScope, targetSlug), async (prevGen) => {
      const expected = target.exists || prevGen !== undefined
        ? prevGen ?? { mtime: target.mtime, version: target.version }
        : undefined;
      try {
        const res = await writeClaudeMd({ scope: targetScope, projectSlug: targetSlug }, content, expected);
        set((s) => applyColumnPatch(s, targetScope, {
          mtime: res.mtime,
          version: res.version,
          savedContent: content,
          exists: true,
          saveAcked: true,
          staleBanner: null,
        }));
        return { mtime: res.mtime, version: res.version };
      } catch (err) {
        failure = err;
        set((s) => applyColumnPatch(s, targetScope, {
          ...(s[targetScope].content === content ? { content: target.content } : {}),
          error: toColumnError(err),
        }));
        return undefined;
      }
    });
    if (failure !== undefined) throw failure;
  }

  return {
    user: { ...EMPTY_COLUMN },
    project: { ...EMPTY_COLUMN },

    async load(scope, projectSlug) {
      set((s) => applyColumnPatch(s, scope, { isLoading: true, error: undefined }));
      try {
        const res = await readClaudeMd({ scope, projectSlug });
        if (!res.exists) {
          // No file yet — the expected empty state (AC4), answered as a value (RU-10.2.2 v2 #32).
          // `absolutePath` lets the create-confirm dialog show where the file will go (AC4.c).
          set((s) => {
            const lastProjectSlug = projectSlug ?? s.lastProjectSlug;
            // Same rule as below: a file gone from under unsaved text asks before emptying it.
            if (showsFile(s, scope, projectSlug) && hasUnsavedEdits(s[scope])) {
              return {
                ...applyColumnPatch(s, scope, {
                  absolutePath: res.absolutePath,
                  isLoading: false,
                  error: undefined,
                  staleBanner: { freshContent: '', freshMtime: '', deleted: true },
                }),
                lastProjectSlug,
              };
            }
            return {
              ...applyColumnPatch(s, scope, {
                content: '',
                savedContent: '',
                mtime: '',
                version: undefined,
                exists: false,
                absolutePath: res.absolutePath,
                isLoading: false,
                staleBanner: null,
                error: undefined,
              }),
              lastProjectSlug,
            };
          });
          return;
        }
        const disk = res.content ?? '';
        set((s) => {
          const col = s[scope];
          const lastProjectSlug = projectSlug ?? s.lastProjectSlug;
          // A read of the file the column already shows must not replace text the user has not
          // saved (RU-11.2 v2 #36 — the workbench prefetch and the panel mount read it back to
          // back; a bundle import reads it again). Keep the draft: take the new generation when
          // the disk still holds what the draft started from, else let the user choose.
          if (showsFile(s, scope, projectSlug) && hasUnsavedEdits(col) && col.content !== disk) {
            return {
              ...applyColumnPatch(s, scope, {
                absolutePath: res.absolutePath ?? col.absolutePath,
                isLoading: false,
                error: undefined,
                ...(disk === col.savedContent
                  ? { mtime: res.mtime, version: res.version, staleBanner: null }
                  : { staleBanner: { freshContent: disk, freshMtime: res.mtime, freshVersion: res.version } }),
              }),
              lastProjectSlug,
            };
          }
          return {
            ...applyColumnPatch(s, scope, {
              content: disk,
              savedContent: disk,
              mtime: res.mtime,
              version: res.version,
              exists: true,
              absolutePath: res.absolutePath ?? '',
              isLoading: false,
              staleBanner: null,
              error: undefined,
            }),
            lastProjectSlug,
          };
        });
      } catch (err) {
        set((s) => applyColumnPatch(s, scope, { isLoading: false, error: toColumnError(err) }));
      }
    },

    setDraft(scope, content) {
      set((s) => applyColumnPatch(s, scope, { content, saveAcked: false }));
    },

    async save(scope, projectSlug) {
      await saveColumn(scope, projectSlug);
    },

    async create(scope, projectSlug) {
      set((s) => applyColumnPatch(s, scope, { isLoading: true, error: undefined }));
      try {
        const res = await createClaudeMd({ scope, projectSlug });
        set((s) => applyColumnPatch(s, scope, {
          content: '',
          savedContent: '',
          mtime: res.mtime,
          version: res.version,
          exists: true,
          isLoading: false,
          staleBanner: null,
          error: undefined,
        }));
      } catch (err) {
        set((s) => applyColumnPatch(s, scope, { isLoading: false, error: toColumnError(err) }));
      }
    },

    applyReload(scope) {
      const banner = get()[scope].staleBanner;
      if (!banner) return;
      set((s) => applyColumnPatch(s, scope, banner.deleted
        ? { content: '', savedContent: '', mtime: '', version: undefined, exists: false, staleBanner: null, saveAcked: false }
        : { content: banner.freshContent, savedContent: banner.freshContent, mtime: banner.freshMtime, version: banner.freshVersion, staleBanner: null, saveAcked: false }));
    },

    async applyOverwrite(scope, projectSlug) {
      const banner = get()[scope].staleBanner;
      if (!banner) return;
      if (banner.deleted) {
        // Keep the draft by creating the file again.
        set((s) => applyColumnPatch(s, scope, { mtime: '', version: undefined, savedContent: '', staleBanner: null }));
        await saveColumn(scope, projectSlug, { unguarded: true });
        return;
      }
      // Bump our expected generation to the disk's current mtime AND content version so the
      // next save bypasses the STALE_WRITE guard for that content only (RU-15.1 v2 #3: a write
      // landing after it is still refused, even at the same mtime). The draft is preserved.
      set((s) => applyColumnPatch(s, scope, {
        mtime: banner.freshMtime,
        version: banner.freshVersion,
        savedContent: banner.freshContent,
        staleBanner: null,
      }));
      await saveColumn(scope, projectSlug);
    },

    async copyAppendSections(direction, sections, projectSlug) {
      const targetScope: HarnessScope = direction === 'toUser' ? 'user' : 'project';
      const target = get()[targetScope];
      const targetSlug = targetScope === 'project' ? projectSlug : undefined;
      const merged = appendMarkdownSections(target.exists ? target.content : '', sections);
      await copyInto(targetScope, targetSlug, merged);
    },

    async copyOverwrite(direction, projectSlug) {
      const targetScope: HarnessScope = direction === 'toUser' ? 'user' : 'project';
      const source = get()[direction === 'toUser' ? 'project' : 'user'];
      const targetSlug = targetScope === 'project' ? projectSlug : undefined;
      await copyInto(targetScope, targetSlug, source.content);
    },

    handleExternalChange(payload, projectSlug) {
      const matched = matchesClaudeMd(payload, projectSlug);
      if (!matched) return;
      const slug = matched === 'project' ? projectSlug : undefined;
      void (async () => {
        // Re-read the disk version. If the user has unsaved changes, surface
        // a staleBanner so they choose. Otherwise silently sync. "Unsaved" is the draft against
        // the text last read or written, not against the new disk (RU-11.2 v2 #36).
        let fresh: { content: string; mtime: string; version?: string } | null = null;
        try {
          if (payload.type !== 'deleted') {
            const res = await readClaudeMd({ scope: matched, projectSlug: slug });
            // `exists: false` = deleted between the event and the read — same as a delete event.
            if (res.exists) fresh = { content: res.content ?? '', mtime: res.mtime, version: res.version };
          }
        } catch {
          return;
        }
        // Judge the column as it is now: text typed during the read is a local edit too.
        const state = get();
        if (!showsFile(state, matched, slug)) return;
        const col = state[matched];
        if (fresh && hasUnsavedEdits(col) && col.content !== fresh.content) {
          const disk = fresh;
          set((s) => applyColumnPatch(s, matched, disk.content === col.savedContent
            // The disk still holds what the draft started from: take its generation, keep the draft.
            ? { mtime: disk.mtime, version: disk.version, staleBanner: null }
            : { staleBanner: { freshContent: disk.content, freshMtime: disk.mtime, freshVersion: disk.version } }));
        } else if (!fresh && hasUnsavedEdits(col)) {
          set((s) => applyColumnPatch(s, matched, {
            staleBanner: { freshContent: '', freshMtime: '', deleted: true },
          }));
        } else if (fresh) {
          set((s) => applyColumnPatch(s, matched, {
            content: fresh!.content,
            savedContent: fresh!.content,
            mtime: fresh!.mtime,
            version: fresh!.version,
            exists: true,
            staleBanner: null,
          }));
        } else {
          set((s) => applyColumnPatch(s, matched, {
            content: '',
            savedContent: '',
            mtime: '',
            version: undefined,
            exists: false,
            staleBanner: null,
          }));
        }
      })();
    },

    reset() {
      set({
        user: { ...EMPTY_COLUMN },
        project: { ...EMPTY_COLUMN },
        lastProjectSlug: undefined,
      });
    },
  };
});

// Re-export so callers do not have to thread @hammoc/shared imports just for the helper.
export { splitMarkdownByH2 };
