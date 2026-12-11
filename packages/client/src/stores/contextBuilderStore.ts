/**
 * Story 31.2: SessionStart context-builder store (Epic 31).
 *
 * Holds one project's context-builder manifest + derived artifact state, and
 * drives the optimistic + debounced whole-manifest save, the disable/cleanup
 * action, and the external-change / STALE_WRITE reload flow. Mirrors the
 * staleConflict / handleExternalChange / resolveStale structure of Story 31.1's
 * `bmadCoreConfigStore`, but the SSoT here is a single JSON manifest object
 * (not per-key AST patches), so the whole manifest is saved on each mutation.
 *
 * Single sources of truth exported here:
 *   - CONTEXT_BUILDER_VARIABLES  — built-in variable widget definitions
 *   - approximateTokens()        — AC4.b isolation point (char/4 fallback today;
 *                                  swap the body to the Story 31.3 tokenizer later)
 *   - the SessionStart hook output caps from spike § 13
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import {
  createDefaultContextBuilderManifest,
  CONTEXT_BUILDER_VARIABLE_IDS,
  type ContextBuilderExternalChange,
  type ContextBuilderManifest,
  type ContextBuilderVariableId,
  type HarnessEngineSkippedFile,
  type HarnessExternalChangeEvent,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import i18n from '../i18n';
import {
  readContextBuilder,
  saveContextBuilder,
  disableContextBuilder,
  resolveContextBuilderExternalChange,
} from '../services/api/contextBuilderApi';

// ---------------------------------------------------------------------------
// Built-in variable definitions — single source of truth for the toggle list.
// Each id maps to i18n `settings.harness.contextBuilder.variable.<id>.{label,description}`.
// ---------------------------------------------------------------------------

export interface ContextBuilderVariableDef {
  id: ContextBuilderVariableId;
  /** True for variables that carry a numeric count input (recentCommits → N). */
  hasCount?: boolean;
}

export const CONTEXT_BUILDER_VARIABLES: ContextBuilderVariableDef[] = [
  { id: 'gitBranch' },
  { id: 'activeBmadStory' },
  { id: 'recentCommits', hasCount: true },
  { id: 'today' },
  { id: 'uncommittedCount' },
];

// Defensive: keep the widget list in lockstep with the shared id list.
void CONTEXT_BUILDER_VARIABLE_IDS;

// ---------------------------------------------------------------------------
// SessionStart hook output caps (spike § 13, 2026-06-01).
//
// Official docs: hook output strings (additionalContext / systemMessage / plain
// stdout) are HARD-CAPPED at 10,000 CHARACTERS. Beyond that the text spills to a
// file + preview and is NOT injected directly. We warn at 80% (8,000) so the
// user trims before hitting the spill. The display unit is bytes (AC4.a); for
// CJK content bytes OVER-estimate chars, so a byte-based threshold is
// conservative (over-warns) — safe.
// ---------------------------------------------------------------------------

export const CONTEXT_BUILDER_HARD_CAP_CHARS = 10000;
export const CONTEXT_BUILDER_SOFT_LIMIT_CHARS = 8000;

export type AssembledSizeLevel = 'ok' | 'warn' | 'over';

/** Classify an assembled-size estimate (chars or bytes-as-proxy) against the caps. */
export function assembledSizeLevel(totalChars: number): AssembledSizeLevel {
  if (totalChars >= CONTEXT_BUILDER_HARD_CAP_CHARS) return 'over';
  if (totalChars >= CONTEXT_BUILDER_SOFT_LIMIT_CHARS) return 'warn';
  return 'ok';
}

/**
 * AC4.b isolation point — the inline token approximation. It receives a *size*
 * in UTF-8 bytes (the only call site, FileListEditor, passes the same byte value
 * it feeds to `formatBytes()`), NOT raw text — so a real tokenizer cannot be
 * slotted in here (there is no text to tokenize). Story 31.3 (§14 spike #1 /
 * AC-B2.b) therefore keeps the inline approximation a PERMANENT byte `size/4`
 * heuristic (4 bytes ≈ 1 token; always `~`-prefixed + the "근사치" notice —
 * multibyte scripts diverge from a char basis, so precise values come from the
 * server). Tokenizer-grade precision lives on the SERVER path: the official
 * `count_tokens` (exact, AC-B3) and an optional server-side tokenizer running on
 * file contents the server already reads. This CORRECTS the earlier "replace
 * ONLY this function body to upgrade" comment, which the measured byte-input
 * contract makes impossible. The parameter is named `byteSize` to be honest
 * about its unit; the runtime signature + positional call site are unchanged.
 */
export function approximateTokens(byteSize: number): number {
  return Math.ceil(Math.max(0, byteSize) / 4);
}

/** True permanently — `approximateTokens` is the byte `size/4` heuristic (drives the `~`/notice). */
export const TOKEN_APPROXIMATION_IS_HEURISTIC = true;

/** The discriminated watcher path the server emits for the manifest (Task A.4). */
export const CONTEXT_BUILDER_EXTERNAL_PATH = '../.hammoc/context-builder.json';

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface ContextBuilderStaleConflict {
  /** Server's current mtime — used as `expectedMtime` for an "overwrite" retry. */
  currentMtime: string;
  /** Server's current content version (RU-15.1 v2 #3) — sent with `currentMtime` on overwrite. */
  currentVersion?: string;
  /** The manifest captured at conflict time (re-applied on overwrite). */
  pendingManifest: ContextBuilderManifest;
}

export interface ContextBuilderState {
  projectSlug?: string;
  manifest: ContextBuilderManifest;
  mtime?: string;
  /**
   * RU-15.1 v2 #3: content version of the manifest file as last read or written — sent with
   * `mtime` so a change that kept the mtime is still caught. Absent from an older server.
   */
  version?: string;
  scriptExists: boolean;
  entryRegistered: boolean;
  /** RU-10.1.2 v2 #18: `.claude/settings.json` as the engine skips it — the entry runs in no Claude session. */
  engineSkipped?: HarnessEngineSkippedFile[];
  /**
   * RU-10.1.2 v2 verify14 #18: a save was refused because the engine skips settings.json — the
   * shown manifest went back to the one on disk (so the switch may read off), and the file
   * still has to be shown with its rewrite action. Cleared by the next read.
   */
  engineRefused?: boolean;
  isLoading: boolean;
  isSaving: boolean;
  error?: { code: string; message: string };
  staleConflict?: ContextBuilderStaleConflict;
  externalChangePending: boolean;
  /**
   * Story 62.2: the manifest file was edited outside Hammoc and waits for an answer. The
   * `manifest` above is the accepted one — the one that runs — and keeps being edited as usual.
   */
  externalChange?: ContextBuilderExternalChange;
  /**
   * RU-09.1.1 v2 #89: the accepted manifest as the server last told us (read, save, answer) —
   * apart from `manifest`, which holds edits not yet saved. A file event whose read shows the
   * same accepted manifest and nothing waiting was not another screen's save.
   */
  acceptedManifest?: ContextBuilderManifest;
  /** RU-09.1.1 v2 #7: the record of the accepted manifest cannot be read or is broken — nothing runs. */
  guardedRecordUnreadable?: boolean;
  /** RU-09.1.1 v2 #71: with it — not used because an unfinished move of the project holds it. */
  guardedRecordHeldByMove?: boolean;
  /** True while an answer to `externalChange` is on the wire — the editors are locked meanwhile. */
  isResolvingExternal: boolean;
  /** AC5.c — indices of acknowledged commands the server flagged (non-blocking notice). */
  secretWarningCommandIndices: number[];

  load: (projectSlug: string) => Promise<void>;
  /** Apply an updater to the manifest, optimistically, then debounce-save the whole object. */
  mutate: (updater: (m: ContextBuilderManifest) => ContextBuilderManifest) => void;
  setEnabled: (on: boolean) => void;
  toggleVariable: (id: ContextBuilderVariableId, on: boolean) => void;
  setRecentCommitsCount: (n: number) => void;
  addFile: (path: string) => void;
  removeFile: (path: string) => void;
  addCustomCommand: (command: string, acknowledged: boolean) => void;
  updateCustomCommand: (index: number, patch: Partial<{ command: string; acknowledged: boolean }>) => void;
  removeCustomCommand: (index: number) => void;
  /** AC1.f — disable + cleanup (retains the declaration as `enabled: false`). */
  disable: () => Promise<void>;
  handleExternalChange: (payload: HarnessExternalChangeEvent, projectSlug?: string) => void;
  /** Story 62.2: a person's accept / discard of the waiting hand edit. */
  resolveExternalChange: (action: 'accept' | 'discard') => Promise<void>;
  resolveStale: (action: 'reload' | 'overwrite') => Promise<void>;
  clearError: () => void;
  reset: () => void;
}

const DEBOUNCE_MS = 300;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
/** True from an edit until the save that carries it has started. */
let savePending = false;
/** A manifest file generation: its mtime and content version (RU-15.1 v2 #3). */
interface FileGeneration {
  mtime: string;
  version?: string;
}

/**
 * The write on the wire, resolving to the generation it produced (undefined when it failed).
 * Writes run one at a time and the next one carries that generation — two saves sent on the
 * same one would make the second meet the first as an outside change.
 */
let inFlight: Promise<FileGeneration | undefined> | undefined;

/** Stop the save timer; true when an edit was waiting for it. */
function takePendingSave(): boolean {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  const was = savePending;
  savePending = false;
  return was;
}

/** Run `write` once the write on the wire is done; it gets that write's resulting generation. */
async function serializeWrite(
  write: (prevWritten: FileGeneration | undefined) => Promise<FileGeneration | undefined>,
): Promise<FileGeneration | undefined> {
  let prevWritten: FileGeneration | undefined;
  while (inFlight) {
    const prev = inFlight;
    prevWritten = await prev.catch(() => undefined);
    if (inFlight === prev) inFlight = undefined;
  }
  const p = write(prevWritten);
  inFlight = p;
  try {
    return await p;
  } finally {
    if (inFlight === p) inFlight = undefined;
  }
}

/** What a STALE_WRITE says is on disk now — the overwrite resends both (RU-15.1 v2 #3). */
function staleCurrentOf(err: ApiError): { currentMtime: string; currentVersion?: string } {
  const details = err.details as { currentMtime?: string; currentVersion?: string } | undefined;
  return {
    currentMtime: details?.currentMtime ?? '',
    ...(details?.currentVersion !== undefined ? { currentVersion: details.currentVersion } : {}),
  };
}

/** Same declaration, read the way the server normalizes it (empty commands dropped, default N). */
function sameManifest(a: ContextBuilderManifest, b: ContextBuilderManifest): boolean {
  const defaultCount = createDefaultContextBuilderManifest().recentCommitsCount;
  const commands = (m: ContextBuilderManifest) => m.customCommands
    .filter((c) => c.command.length > 0)
    .map((c) => `${c.acknowledged ? 1 : 0}${c.command}`);
  return a.enabled === b.enabled
    && JSON.stringify(a.files) === JSON.stringify(b.files)
    && CONTEXT_BUILDER_VARIABLE_IDS.every((id) => (a.variables[id] === true) === (b.variables[id] === true))
    && (a.recentCommitsCount ?? defaultCount) === (b.recentCommitsCount ?? defaultCount)
    && JSON.stringify(commands(a)) === JSON.stringify(commands(b));
}

function toStoreError(err: unknown): { code: string; message: string } {
  return { code: err instanceof ApiError ? err.code : 'UNKNOWN_ERROR', message: (err as Error).message };
}

/**
 * Save a manifest whose panel is gone (left the screen, switched project). The store no longer
 * shows that project, so the result is not written back; a failure is the only thing left to say.
 */
function saveDetached(
  projectSlug: string,
  manifest: ContextBuilderManifest,
  mtime: string | undefined,
  version: string | undefined,
): void {
  void serializeWrite(async (prevWritten) => {
    try {
      const expected = prevWritten ?? (mtime !== undefined ? { mtime, version } : undefined);
      const res = await saveContextBuilder(projectSlug, manifest, expected?.mtime, expected?.version);
      return { mtime: res.mtime, version: res.version };
    } catch (err) {
      toast.error(i18n.t('settings:harness.lateSaveFailed', {
        file: 'context-builder.json',
        message: (err as Error).message,
      }));
      return undefined;
    }
  });
}

export const useContextBuilderStore = create<ContextBuilderState>((set, get) => {
  /** The saving cue stays on while an edit still waits for its save. */
  function settleSaving(): void {
    set({ isSaving: savePending });
  }

  /**
   * The server refused an enabled save because the engine skips settings.json, before writing
   * anything (RU-10.1.2 v2 verify14 #18). Show what is on disk again — a refused turn-on reads
   * off — with that file, and drop the edits made meanwhile: they would meet the same refusal
   * and, sent after this, put the refused manifest back. Runs inside the refused write, so no
   * save goes out before it.
   */
  async function showSavedAfterRefusal(projectSlug: string, err: ApiError): Promise<void> {
    const error = toStoreError(err);
    try {
      const res = await readContextBuilder(projectSlug);
      if (get().projectSlug !== projectSlug) return;
      set({
        manifest: res.manifest,
        acceptedManifest: res.manifest,
        mtime: res.mtime,
        version: res.version,
        scriptExists: res.scriptExists,
        entryRegistered: res.entryRegistered,
        engineSkipped: res.engineSkipped,
        engineRefused: true,
        externalChange: res.externalChange,
        guardedRecordUnreadable: res.guardedRecordUnreadable === true,
        guardedRecordHeldByMove: res.guardedRecordHeldByMove === true,
        error,
      });
    } catch {
      if (get().projectSlug !== projectSlug) return;
      // What is on disk is unknown — the reload cue says the shown manifest is not it.
      set({ error, externalChangePending: true });
    }
    takePendingSave();
    settleSaving();
  }

  function isEngineRefusal(err: unknown): err is ApiError {
    return err instanceof ApiError && err.code === 'HARNESS_ENGINE_UNREADABLE';
  }

  async function flushSave(): Promise<void> {
    await serializeWrite(async (prevWritten) => {
      // An earlier flush already carried this edit (its timer fired while that one waited).
      if (!takePendingSave()) return prevWritten;
      const { projectSlug, manifest, mtime, version } = get();
      if (!projectSlug) {
        settleSaving();
        return undefined;
      }
      try {
        const res = await saveContextBuilder(projectSlug, manifest, mtime, version);
        settleSaving();
        if (get().projectSlug !== projectSlug) return { mtime: res.mtime, version: res.version };
        set({
          mtime: res.mtime,
          version: res.version,
          acceptedManifest: manifest,
          scriptExists: manifest.enabled && res.scriptPath.length > 0,
          entryRegistered: manifest.enabled,
          // An enabled save is refused while the engine skips settings.json — this one was read.
          ...(manifest.enabled ? { engineSkipped: undefined } : {}),
          secretWarningCommandIndices: res.secretWarningCommandIndices ?? [],
          error: undefined,
          // The whole manifest was written on the generation we held, so disk is what we show —
          // a reload cue left from before is no longer true (another screen's save in between
          // would have refused this one as stale) (RU-11.2 v2 #40).
          externalChangePending: false,
        });
        return { mtime: res.mtime, version: res.version };
      } catch (err) {
        settleSaving();
        if (get().projectSlug !== projectSlug) return undefined;
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // Edits made during the round trip are in the manifest the conflict carries — the
          // choice covers them, and sent on their own they would only meet the same conflict.
          takePendingSave();
          set({ staleConflict: { ...staleCurrentOf(err), pendingManifest: get().manifest } });
          settleSaving();
          return undefined;
        }
        if (isEngineRefusal(err)) {
          await showSavedAfterRefusal(projectSlug, err);
          return undefined;
        }
        set({ error: toStoreError(err) });
        return undefined;
      }
    });
  }

  /** Send the edit still waiting for its timer, or wait for the write on the wire. */
  async function flushIfPending(): Promise<void> {
    if (savePending) await flushSave();
    else await serializeWrite(async (prevWritten) => prevWritten);
  }

  function scheduleSave(): void {
    savePending = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, DEBOUNCE_MS);
  }

  return {
    manifest: createDefaultContextBuilderManifest(),
    scriptExists: false,
    entryRegistered: false,
    isLoading: false,
    isSaving: false,
    externalChangePending: false,
    isResolvingExternal: false,
    secretWarningCommandIndices: [],

    async load(projectSlug) {
      const prev = get();
      if (prev.projectSlug && prev.projectSlug !== projectSlug && takePendingSave()) {
        saveDetached(prev.projectSlug, prev.manifest, prev.mtime, prev.version);
      }
      set({ projectSlug, isLoading: true, error: undefined, externalChangePending: false });
      // The edit still waiting goes out first — a reload reads it back instead of dropping it,
      // and a read never lands between our own write and its mtime.
      await flushIfPending();
      if (get().projectSlug !== projectSlug) return;
      if (get().staleConflict) {
        // The waiting edit met an outside change — the conflict modal asks before anything is read.
        set({ isLoading: false });
        return;
      }
      try {
        const res = await readContextBuilder(projectSlug);
        if (get().projectSlug !== projectSlug) return;
        set({
          manifest: res.manifest,
          acceptedManifest: res.manifest,
          mtime: res.mtime,
          version: res.version,
          scriptExists: res.scriptExists,
          entryRegistered: res.entryRegistered,
          engineSkipped: res.engineSkipped,
          engineRefused: false,
          isLoading: false,
          staleConflict: undefined,
          externalChangePending: false,
          externalChange: res.externalChange,
          guardedRecordUnreadable: res.guardedRecordUnreadable === true,
          guardedRecordHeldByMove: res.guardedRecordHeldByMove === true,
          secretWarningCommandIndices: [],
        });
      } catch (err) {
        if (get().projectSlug !== projectSlug) return;
        set({ isLoading: false, error: toStoreError(err) });
      }
    },

    mutate(updater) {
      set((s) => ({ manifest: updater(s.manifest), isSaving: true, error: undefined }));
      scheduleSave();
    },

    setEnabled(on) {
      if (!on) {
        void get().disable();
        return;
      }
      get().mutate((m) => ({ ...m, enabled: true }));
    },

    toggleVariable(id, on) {
      get().mutate((m) => ({ ...m, variables: { ...m.variables, [id]: on } }));
    },

    setRecentCommitsCount(n) {
      const safe = Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
      get().mutate((m) => ({ ...m, recentCommitsCount: safe }));
    },

    addFile(path) {
      const trimmed = path.trim();
      if (!trimmed) return;
      get().mutate((m) => (m.files.includes(trimmed) ? m : { ...m, files: [...m.files, trimmed] }));
    },

    removeFile(path) {
      get().mutate((m) => ({ ...m, files: m.files.filter((f) => f !== path) }));
    },

    addCustomCommand(command, acknowledged) {
      const trimmed = command.trim();
      if (!trimmed) return;
      get().mutate((m) => ({ ...m, customCommands: [...m.customCommands, { command: trimmed, acknowledged }] }));
    },

    updateCustomCommand(index, patch) {
      get().mutate((m) => ({
        ...m,
        customCommands: m.customCommands.map((c, i) => (i === index ? { ...c, ...patch } : c)),
      }));
    },

    removeCustomCommand(index) {
      get().mutate((m) => ({ ...m, customCommands: m.customCommands.filter((_, i) => i !== index) }));
    },

    async disable() {
      const { projectSlug } = get();
      if (!projectSlug) return;
      set({ isSaving: true, error: undefined });
      // The server turns off the manifest on disk — the edit still waiting must be on it first,
      // or a removed command comes back when the builder is turned on again.
      await flushIfPending();
      if (get().projectSlug !== projectSlug || get().staleConflict) return;
      // The off is in the held manifest before it goes out: an edit made during the round trip
      // is saved after it — or sent on its own when the panel is left — and must carry the off,
      // not the manifest from before it (that save would turn the builder back on).
      set((s) => ({ manifest: { ...s.manifest, enabled: false } }));
      let disabled = false;
      await serializeWrite(async () => {
        try {
          // Turning off rewrites the manifest — the next write (an edit made meanwhile) must
          // carry the mtime it produced, or it meets our own write as an outside change.
          const res = await disableContextBuilder(projectSlug, get().mtime, get().version);
          disabled = true;
          if (get().projectSlug === projectSlug) {
            set({ mtime: res.mtime, version: res.version, scriptExists: false, entryRegistered: false });
          }
          return { mtime: res.mtime, version: res.version };
        } catch (err) {
          if (get().projectSlug !== projectSlug) return undefined;
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            set({ staleConflict: { ...staleCurrentOf(err), pendingManifest: { ...get().manifest, enabled: false } } });
            return undefined;
          }
          // Not turned off: the builder still runs, so the held manifest says so again.
          set((s) => ({ manifest: { ...s.manifest, enabled: true }, error: toStoreError(err) }));
          return undefined;
        } finally {
          settleSaving();
        }
      });
      if (disabled && get().projectSlug === projectSlug) await get().load(projectSlug);
    },

    handleExternalChange(payload, projectSlug) {
      const slug = projectSlug ?? get().projectSlug;
      if (!slug) return;
      if (payload.projectSlug && payload.projectSlug !== slug) return;
      if (payload.path !== CONTEXT_BUILDER_EXTERNAL_PATH) return;
      // Story 62.2: a hand edit no longer replaces what runs — ask the server what changed.
      // A hand edit waits (the server keeps it across our saves, so the open draft stays
      // editable on the new mtime). Nothing waiting and the accepted manifest the one we know:
      // the file went back to it (a hand edit undone outside, another tab's discard) — the
      // notice goes and the draft stays editable on the new mtime too (RU-09.1.1 v2 #89).
      // Anything else (another screen's save) keeps the reload cue.
      void readContextBuilder(slug)
        .then((res) => {
          if (get().projectSlug !== slug) return;
          if (res.externalChange) {
            set({ externalChange: res.externalChange, mtime: res.mtime, version: res.version });
            return;
          }
          const known = get().acceptedManifest;
          if (known && sameManifest(known, res.manifest)) {
            set({ externalChange: undefined, mtime: res.mtime, version: res.version });
          } else {
            set({ externalChange: undefined, externalChangePending: true });
          }
        })
        .catch(() => {
          if (get().projectSlug === slug) set({ externalChangePending: true });
        });
    },

    async resolveExternalChange(action) {
      const { projectSlug, externalChange } = get();
      if (!projectSlug || !externalChange) return;
      // The answer replaces the shown manifest with the one the server keeps, so the editors are
      // locked until it lands, and the edit made just before it goes out first (the server keeps
      // the waiting hand edit across our saves).
      set({ isSaving: true, isResolvingExternal: true, error: undefined });
      if (savePending || inFlight) {
        await flushIfPending();
        if (get().projectSlug !== projectSlug || get().staleConflict) {
          set({ isResolvingExternal: false });
          return;
        }
      }
      let failure: unknown;
      await serializeWrite(async () => {
        try {
          // The manifest the panel showed — the server refuses (409) when another one waits now.
          const res = await resolveContextBuilderExternalChange(projectSlug, action, externalChange.manifest);
          // Answered for a project the panel no longer shows: its state is not this one's.
          if (get().projectSlug !== projectSlug) return { mtime: res.mtime, version: res.version };
          set({
            manifest: res.manifest,
            acceptedManifest: res.manifest,
            mtime: res.mtime,
            version: res.version,
            scriptExists: res.scriptExists,
            entryRegistered: res.entryRegistered,
            engineSkipped: res.engineSkipped,
            externalChange: res.externalChange,
            externalChangePending: false,
          });
          return { mtime: res.mtime, version: res.version };
        } catch (err) {
          failure = err;
          return undefined;
        } finally {
          set({ isResolvingExternal: false });
          settleSaving();
        }
      });
      if (failure !== undefined && get().projectSlug === projectSlug) {
        const err = failure;
        // Nothing was applied; the notice stays for another try.
        set({ error: toStoreError(err) });
        // The manifest changed again since it was shown: show the one that waits now.
        if (err instanceof ApiError && err.code === 'EXTERNAL_CHANGE_STALE') {
          void readContextBuilder(projectSlug)
            .then((res) => {
              if (get().projectSlug === projectSlug) {
                set({ externalChange: res.externalChange, acceptedManifest: res.manifest, mtime: res.mtime, version: res.version });
              }
            })
            .catch(() => { /* the next open shows it */ });
        }
      }
    },

    async resolveStale(action) {
      const { projectSlug, staleConflict } = get();
      if (!projectSlug || !staleConflict) return;
      if (action === 'reload') {
        takePendingSave();
        set({ staleConflict: undefined });
        await get().load(projectSlug);
        return;
      }
      // overwrite — re-save the captured manifest on what the conflict reported: the server's
      // current mtime and content version (RU-15.1 v2 #3).
      set({ staleConflict: undefined, isSaving: true });
      await serializeWrite(async () => {
        try {
          const res = await saveContextBuilder(
            projectSlug,
            staleConflict.pendingManifest,
            staleConflict.currentMtime,
            staleConflict.currentVersion,
          );
          if (get().projectSlug !== projectSlug) return { mtime: res.mtime, version: res.version };
          // The shown manifest stays as it is, like a plain save's: it is the captured one, or
          // that one plus an edit made while the overwrite was on the wire, which the waiting
          // save then carries on the generation written here. Putting the captured one back
          // would drop that edit (RU-11.2 v2 #40).
          set({
            mtime: res.mtime,
            version: res.version,
            acceptedManifest: staleConflict.pendingManifest,
            scriptExists: staleConflict.pendingManifest.enabled && res.scriptPath.length > 0,
            entryRegistered: staleConflict.pendingManifest.enabled,
            ...(staleConflict.pendingManifest.enabled ? { engineSkipped: undefined } : {}),
            secretWarningCommandIndices: res.secretWarningCommandIndices ?? [],
            error: undefined,
            // The overwrite wrote the whole manifest: disk is what we show (RU-11.2 v2 #40).
            externalChangePending: false,
          });
          return { mtime: res.mtime, version: res.version };
        } catch (err) {
          if (get().projectSlug !== projectSlug) return undefined;
          if (isEngineRefusal(err)) await showSavedAfterRefusal(projectSlug, err);
          else set({ error: toStoreError(err) });
          return undefined;
        } finally {
          settleSaving();
        }
      });
    },

    clearError() {
      set({ error: undefined });
    },

    reset() {
      // Leaving the panel sends the edit still waiting instead of dropping it.
      const { projectSlug, manifest, mtime, version } = get();
      if (takePendingSave() && projectSlug) saveDetached(projectSlug, manifest, mtime, version);
      set({
        projectSlug: undefined,
        manifest: createDefaultContextBuilderManifest(),
        mtime: undefined,
        version: undefined,
        scriptExists: false,
        entryRegistered: false,
        engineSkipped: undefined,
        engineRefused: undefined,
        isLoading: false,
        isSaving: false,
        error: undefined,
        staleConflict: undefined,
        externalChangePending: false,
        externalChange: undefined,
        acceptedManifest: undefined,
        guardedRecordUnreadable: undefined,
        guardedRecordHeldByMove: undefined,
        isResolvingExternal: false,
        secretWarningCommandIndices: [],
      });
    },
  };
});
