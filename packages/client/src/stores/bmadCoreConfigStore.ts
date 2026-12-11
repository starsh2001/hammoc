/**
 * Story 31.1: BMad core-config editor store (Epic 31).
 *
 * Holds the parsed known/unknown key partition + raw text + mtime for one
 * project's `.bmad-core/core-config.yaml`, and drives the form ⇄ raw toggle,
 * debounced AST patches, and the external-change / STALE_WRITE reload flow.
 *
 * `BMAD_KNOWN_KEYS_MATRIX` is the single source of truth for the 18-key form
 * (group + widget per key); `BMAD_REQUIRED_KEYS` is the Task 0.5 seed from
 * spike § 11 (the scalar keys whose empty value would break BMad agent load).
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import type {
  BmadCoreConfigKnownKeys,
  BmadCoreConfigParseError,
  HarnessStructuredPatchOp,
  HarnessExternalChangeEvent,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { registerUnsavedEditProbe } from '../utils/unsavedEdits';
import { lineFirstDiff } from '../utils/lineDiff';
import i18n from '../i18n';
import {
  readBmadConfig,
  patchBmadConfig,
  writeRawBmadConfig,
  type BmadConfigGeneration,
} from '../services/api/bmadCoreConfigApi';

// ---------------------------------------------------------------------------
// 18-key matrix — single source of truth for group + widget per key (AC2).
// ---------------------------------------------------------------------------

export type BmadWidgetType = 'boolean' | 'path' | 'string' | 'glob' | 'array';
export type BmadGroup = 'general' | 'qa' | 'prd' | 'architecture' | 'brownfieldEpic';

export interface BmadKeyDef {
  /** Dot-path id — i18n key fragment + `data-testid` segment, e.g. "prd.epicFilePattern". */
  id: string;
  /** AST path used by the patch op + optimistic local update, e.g. ['prd','epicFilePattern']. */
  path: string[];
  group: BmadGroup;
  widget: BmadWidgetType;
}

/** The 5 groups in render order — `general` first, then the 4 nested groups. */
export const BMAD_GROUPS: BmadGroup[] = ['general', 'qa', 'prd', 'architecture', 'brownfieldEpic'];

export const BMAD_KNOWN_KEYS_MATRIX: BmadKeyDef[] = [
  { id: 'markdownExploder', path: ['markdownExploder'], group: 'general', widget: 'boolean' },
  { id: 'qa.qaLocation', path: ['qa', 'qaLocation'], group: 'qa', widget: 'path' },
  { id: 'prd.prdFile', path: ['prd', 'prdFile'], group: 'prd', widget: 'path' },
  { id: 'prd.prdVersion', path: ['prd', 'prdVersion'], group: 'prd', widget: 'string' },
  { id: 'prd.prdSharded', path: ['prd', 'prdSharded'], group: 'prd', widget: 'boolean' },
  { id: 'prd.prdShardedLocation', path: ['prd', 'prdShardedLocation'], group: 'prd', widget: 'path' },
  { id: 'prd.epicFilePattern', path: ['prd', 'epicFilePattern'], group: 'prd', widget: 'glob' },
  { id: 'architecture.architectureFile', path: ['architecture', 'architectureFile'], group: 'architecture', widget: 'path' },
  { id: 'architecture.architectureVersion', path: ['architecture', 'architectureVersion'], group: 'architecture', widget: 'string' },
  { id: 'architecture.architectureSharded', path: ['architecture', 'architectureSharded'], group: 'architecture', widget: 'boolean' },
  { id: 'architecture.architectureShardedLocation', path: ['architecture', 'architectureShardedLocation'], group: 'architecture', widget: 'path' },
  { id: 'customTechnicalDocuments', path: ['customTechnicalDocuments'], group: 'general', widget: 'array' },
  { id: 'devLoadAlwaysFiles', path: ['devLoadAlwaysFiles'], group: 'general', widget: 'array' },
  { id: 'brownfieldEpic.updateOnCreate', path: ['brownfieldEpic', 'updateOnCreate'], group: 'brownfieldEpic', widget: 'array' },
  { id: 'brownfieldEpic.doNotUpdate', path: ['brownfieldEpic', 'doNotUpdate'], group: 'brownfieldEpic', widget: 'array' },
  { id: 'devDebugLog', path: ['devDebugLog'], group: 'general', widget: 'path' },
  { id: 'devStoryLocation', path: ['devStoryLocation'], group: 'general', widget: 'path' },
  { id: 'slashPrefix', path: ['slashPrefix'], group: 'general', widget: 'string' },
];

/**
 * Keys whose empty/blank value would break BMad agent load (spike § 11 — Task
 * 0.5 seed). Only scalar keys where emptiness is fatal: `devLoadAlwaysFiles` is
 * load-bearing too but an empty array is functionally valid, so it is excluded
 * to avoid a false-positive warning. The warning is advisory — save still
 * proceeds on user confirmation (AC6.c).
 */
export const BMAD_REQUIRED_KEYS: string[] = ['devStoryLocation', 'qa.qaLocation', 'slashPrefix'];

export function isRequiredBmadKey(id: string): boolean {
  return BMAD_REQUIRED_KEYS.includes(id);
}

/** The discriminated watcher path the server emits for this file (Task A.4). */
export const BMAD_CONFIG_EXTERNAL_PATH = '../.bmad-core/core-config.yaml';

/**
 * The file text as the Raw editor (CodeMirror) holds it: it treats \r\n, \r and \n all as line
 * breaks and hands its text back joined with "\n" (RU-11.2 v2 #31, verify8 new-A).
 */
export function asEditorText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

/**
 * The text to write for `text` edited from `original` (RU-11.2 v2 #43, verify21 new-A; #44,
 * verify23 new-A): the editor hands every edit back joined with "\n", so each line break gets
 * the file's own back — an edit changes the lines it touched, not every line break.
 *
 * The editor text is the file with its line breaks as "\n" plus the user's edit, so diffing it
 * against the file in that same form tells which "\n" the edit did not touch; each of those is
 * written as the file's line break at that place (\r\n, \r or \n — a file may mix them). A line
 * break inside an edit is written as the file's most used one (on a tie, its last one). Only
 * the line breaks are chosen: the text written is the editor text with "\n" replaced.
 *
 * Written one after the other, a "\r" and an "\n" with nothing between them read back as one
 * "\r\n" (verify24 new-A). The file never has that pair as two breaks, but an edit can put an
 * empty line between them; one of the two is then rewritten so the text written always reads
 * back as the editor text. The one rewritten is a break inside the edit where there is one
 * (verify25 new-A): a "\r" picked inside the edit becomes "\r\n" (which joins with nothing on
 * either side), an "\n" picked inside the edit becomes "\r". Only when both are the file's own
 * (an edit emptied the line between them) does the untouched "\n" become "\r".
 */
export function withFileLineBreaks(text: string, original: string | undefined): string {
  if (original === undefined || !original.includes('\r')) return text;
  const breaks = original.match(/\r\n|\r|\n/g) ?? [];
  const counts = new Map<string, number>();
  for (const b of breaks) counts.set(b, (counts.get(b) ?? 0) + 1);
  let fallback = breaks[breaks.length - 1];
  for (const [b, n] of counts) if (n > (counts.get(fallback) ?? 0)) fallback = b;

  const base = asEditorText(original);
  const edited = asEditorText(text);
  const changes = lineFirstDiff(base, edited);
  const out: string[] = [];
  let changeIndex = 0;
  let delta = 0; // base offset minus edited offset past the changes so far
  let baseBreak = 0; // line breaks of `base` before `baseScan`
  let baseScan = 0;
  let from = 0;
  let written = ''; // the line break written last
  let writtenInChange = false; // whether that line break lies inside an edit
  for (let p = edited.indexOf('\n'); p !== -1; p = edited.indexOf('\n', p + 1)) {
    while (changeIndex < changes.length && changes[changeIndex].toB <= p) {
      delta = changes[changeIndex].toA - changes[changeIndex].toB;
      changeIndex++;
    }
    const inChange = changeIndex < changes.length && changes[changeIndex].fromB <= p;
    let lineBreak = fallback;
    if (!inChange) {
      const q = p + delta;
      for (; baseScan < q; baseScan++) if (base.charCodeAt(baseScan) === 10) baseBreak++;
      lineBreak = breaks[baseBreak] ?? fallback;
    }
    if (lineBreak === '\n' && written === '\r' && from === p) {
      if (!inChange && writtenInChange) out[out.length - 1] = '\r\n';
      else lineBreak = '\r';
    }
    written = lineBreak;
    writtenInChange = inChange;
    out.push(edited.slice(from, p), lineBreak);
    from = p + 1;
  }
  out.push(edited.slice(from));
  return out.join('');
}

// ---------------------------------------------------------------------------
// Path helpers — immutable nested get/set/delete over the known-keys object.
// ---------------------------------------------------------------------------

export function getAtPath(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * The value of a text key (string / path / glob widget) as text. YAML gives a hand-written
 * `prdVersion: 4` a number — valid config the widget must show, not a string it can assume.
 */
export function textAtPath(obj: unknown, path: string[]): string {
  const value = getAtPath(obj, path);
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Immutably set `value` at `path` (creating intermediate objects). `undefined` deletes the leaf. */
function setAtPath<T extends Record<string, unknown>>(obj: T, path: string[], value: unknown): T {
  if (path.length === 0) return obj;
  const [head, ...rest] = path;
  const clone: Record<string, unknown> = { ...obj };
  if (rest.length === 0) {
    if (value === undefined) {
      delete clone[head];
    } else {
      clone[head] = value;
    }
  } else {
    const child = (clone[head] && typeof clone[head] === 'object' && !Array.isArray(clone[head]))
      ? (clone[head] as Record<string, unknown>)
      : {};
    clone[head] = setAtPath(child, rest, value);
  }
  return clone as T;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface StaleConflict {
  /** Server's current mtime — used as `expectedMtime` for an "overwrite" retry. */
  currentMtime: string;
  /**
   * Server's current content version (RU-15.1 v2 #3) — sent beside `currentMtime` on the
   * "overwrite" retry, so a write landing after the conflict is still refused at the same mtime.
   */
  currentVersion?: string;
  /** Pending form ops captured at conflict time (form-mode save). */
  pendingOps?: HarnessStructuredPatchOp[];
  /** Pending raw draft captured at conflict time (raw-mode save). */
  pendingRaw?: string;
}

export interface BmadCoreConfigState {
  projectSlug?: string;
  rawContent?: string;
  mtime?: string;
  /** Content version of the file last read or written (RU-15.1 v2 #3) — guards beside `mtime`. */
  version?: string;
  knownKeys: BmadCoreConfigKnownKeys;
  unknownKeys: Record<string, unknown>;
  /**
   * Set when the file on disk cannot be read as a config (the server's read says why). The key
   * partition is then empty because the file is broken, so the panel stays in Raw — Form is
   * refused — until a read finds it fixed (RU-10.2.2 v2 #26).
   */
  parseError?: BmadCoreConfigParseError;
  isLoading: boolean;
  error?: { code: string; message: string };
  mode: 'form' | 'raw';
  /** Unsaved raw-editor text (raw mode). undefined ⇔ no pending raw edit. */
  dirtyRawDraft?: string;
  /** True while a debounced form patch is queued/in-flight (drives a subtle "saving" hint). */
  isSaving: boolean;
  /** Set when a write returned HARNESS_STALE_WRITE — drives the reload/overwrite modal. */
  staleConflict?: StaleConflict;
  /** Set when the watcher reports an external change while the panel is open (AC3.d). */
  externalChangePending: boolean;

  load: (projectSlug: string) => Promise<void>;
  setMode: (mode: 'form' | 'raw') => void;
  /** Optimistic + debounced AST patch of a single known key (AC2.b, AC3.a). */
  patchKey: (path: string[], value: unknown) => void;
  /**
   * Switch to the Raw editor showing the file as it is on disk now: form edits still waiting
   * go out first (or are dropped when `discardPending`), then the file is read back — a form
   * save changes the file, so the text from the last read is no longer it.
   */
  enterRaw: (opts?: { discardPending?: boolean }) => Promise<void>;
  /**
   * Stop the debounce so form edits not yet sent stay unsent while the user is asked about
   * them (RU-11.2 v2 #29). Returns whether any are waiting — a write already on the wire
   * cannot be taken back, so with none waiting there is nothing to ask about.
   */
  holdPending: () => boolean;
  /** End a hold: the edits it kept go out now. */
  releasePending: () => Promise<void>;
  /** Save the raw-editor draft verbatim (AC5.b), in the line breaks of the file as read. */
  writeRaw: (draft: string) => Promise<void>;
  setDirtyRawDraft: (draft: string | undefined) => void;
  /** Route a watcher event; no-op unless it targets this project's core-config.yaml. */
  handleExternalChange: (payload: HarnessExternalChangeEvent, projectSlug?: string) => void;
  /** Resolve a STALE_WRITE conflict: reload fresh, or overwrite with the server mtime. */
  resolveStale: (action: 'reload' | 'overwrite') => Promise<void>;
  clearError: () => void;
  reset: () => void;
}

const DEBOUNCE_MS = 300;

// Module-level debounce state (kept out of the store so it never triggers a
// re-render). Pending ops are keyed by their JSON path so a rapid sequence of
// edits to the same key collapses into one op.
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let pendingOps = new Map<string, HarnessStructuredPatchOp>();
/** While true the waiting ops are not sent on a timer (see `holdPending`). */
let holding = false;
/**
 * The write on the wire, resolving to the file generation (mtime + content version) it produced
 * (undefined when it failed). Writes run one at a time and the next one carries that generation —
 * two writes sent on the same one would make the second meet the first as an outside change.
 */
let inFlight: Promise<BmadConfigGeneration | undefined> | undefined;

/** The generation a store snapshot holds (undefined before the first read — an unguarded write). */
function generationOf(s: { mtime?: string; version?: string }): BmadConfigGeneration | undefined {
  return s.mtime !== undefined ? { mtime: s.mtime, version: s.version } : undefined;
}

/** Take the waiting ops (and stop their timer, ending any hold) — the caller sends or drops them. */
function takePendingOps(): HarnessStructuredPatchOp[] {
  holding = false;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  const ops = Array.from(pendingOps.values());
  pendingOps = new Map();
  return ops;
}

/** Run `write` once the write on the wire is done; it gets that write's resulting generation. */
async function serializeWrite(
  write: (prev: BmadConfigGeneration | undefined) => Promise<BmadConfigGeneration | undefined>,
): Promise<BmadConfigGeneration | undefined> {
  let prevGen: BmadConfigGeneration | undefined;
  while (inFlight) {
    const prev = inFlight;
    prevGen = await prev.catch(() => undefined);
    if (inFlight === prev) inFlight = undefined;
  }
  const p = write(prevGen);
  inFlight = p;
  try {
    return await p;
  } finally {
    if (inFlight === p) inFlight = undefined;
  }
}

function toStoreError(err: unknown): { code: string; message: string } {
  return { code: err instanceof ApiError ? err.code : 'UNKNOWN_ERROR', message: (err as Error).message };
}

/** What a STALE_WRITE names as on disk now — both halves the "overwrite" retry resends. */
function staleCurrentOf(err: ApiError): Pick<StaleConflict, 'currentMtime' | 'currentVersion'> {
  const details = err.details as { currentMtime?: string; currentVersion?: string } | undefined;
  return {
    currentMtime: details?.currentMtime ?? '',
    ...(details?.currentVersion !== undefined ? { currentVersion: details.currentVersion } : {}),
  };
}

/**
 * Send ops whose panel is gone (left the screen, switched project). The store no longer shows
 * that project, so the result is not written back; a failure is the only thing left to say.
 */
function sendDetached(projectSlug: string, ops: HarnessStructuredPatchOp[], generation: BmadConfigGeneration | undefined): void {
  void serializeWrite(async (prevGen) => {
    try {
      const res = await patchBmadConfig(projectSlug, ops, prevGen ?? generation);
      return { mtime: res.mtime, version: res.version };
    } catch (err) {
      toast.error(i18n.t('settings:harness.lateSaveFailed', {
        file: 'core-config.yaml',
        message: (err as Error).message,
      }));
      return undefined;
    }
  });
}

export const useBmadCoreConfigStore = create<BmadCoreConfigState>((set, get) => {
  /** The saving cue stays on while anything is still waiting or on the wire. */
  function settleSaving(): void {
    set({ isSaving: pendingOps.size > 0 || debounceTimer !== undefined });
  }

  /** Re-read the file after a failed save so the form shows what is on disk, not the lost edit. */
  async function showDiskAfterFailure(projectSlug: string): Promise<void> {
    try {
      const res = await readBmadConfig(projectSlug);
      if (get().projectSlug !== projectSlug) return;
      let knownKeys = res.knownKeys as Record<string, unknown>;
      for (const op of pendingOps.values()) knownKeys = setAtPath(knownKeys, op.path.map(String), op.value);
      set({
        rawContent: res.content,
        mtime: res.mtime,
        version: res.version,
        knownKeys: knownKeys as BmadCoreConfigKnownKeys,
        unknownKeys: res.unknownKeys,
        // A save refused because the file broke under the form: the form cannot show it — Raw can.
        parseError: res.parseError,
        ...(res.parseError ? { mode: 'raw' as const } : {}),
      });
    } catch {
      // The error stays on screen; the next load shows the disk state.
    }
  }

  async function flushPending(): Promise<void> {
    await serializeWrite(async (prevGen) => {
      const ops = takePendingOps();
      const state = get();
      const { projectSlug } = state;
      if (!projectSlug || ops.length === 0) {
        settleSaving();
        // Nothing written — pass the previous write's generation on, or a write queued behind
        // this one (an edit sent detached on leaving) would go out on the generation before it.
        return prevGen;
      }
      try {
        const next = await patchBmadConfig(projectSlug, ops, generationOf(state));
        settleSaving();
        if (get().projectSlug === projectSlug) set({ mtime: next.mtime, version: next.version, error: undefined });
        return { mtime: next.mtime, version: next.version };
      } catch (err) {
        if (get().projectSlug !== projectSlug) {
          settleSaving();
          return undefined;
        }
        if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
          // Edits made during the round trip belong to the same choice (reload drops them all,
          // overwrite sends them all) — sent on their own they would only meet the same conflict.
          const rest = takePendingOps();
          set({ staleConflict: { ...staleCurrentOf(err), pendingOps: [...ops, ...rest] } });
          settleSaving();
          return undefined;
        }
        set({ error: toStoreError(err) });
        settleSaving();
        await showDiskAfterFailure(projectSlug);
        return undefined;
      }
    });
  }

  return {
    knownKeys: {},
    unknownKeys: {},
    isLoading: false,
    mode: 'form',
    isSaving: false,
    externalChangePending: false,

    async load(projectSlug: string) {
      const prev = get();
      if (prev.projectSlug && prev.projectSlug !== projectSlug) {
        const ops = takePendingOps();
        if (ops.length > 0) sendDetached(prev.projectSlug, ops, generationOf(prev));
      }
      set({ projectSlug, isLoading: true, error: undefined, externalChangePending: false });
      // Form edits still waiting go out first — a reload reads them back instead of dropping
      // them, and a read never lands between our own write and its mtime.
      await flushPending();
      if (get().projectSlug !== projectSlug) return;
      if (get().staleConflict) {
        // The waiting edit met an outside change — the conflict modal asks before anything is read.
        set({ isLoading: false });
        return;
      }
      try {
        const res = await readBmadConfig(projectSlug);
        if (get().projectSlug !== projectSlug) return;
        set({
          rawContent: res.content,
          mtime: res.mtime,
          version: res.version,
          knownKeys: res.knownKeys,
          unknownKeys: res.unknownKeys,
          // A file that does not read as a config opens in Raw to be repaired, not as an empty form.
          parseError: res.parseError,
          ...(res.parseError ? { mode: 'raw' as const } : {}),
          isLoading: false,
          dirtyRawDraft: undefined,
          staleConflict: undefined,
          externalChangePending: false,
        });
      } catch (err) {
        if (get().projectSlug !== projectSlug) return;
        set({ isLoading: false, error: toStoreError(err) });
      }
    },

    async enterRaw(opts) {
      const { projectSlug } = get();
      if (!projectSlug) return;
      if (opts?.discardPending) takePendingOps();
      await get().load(projectSlug);
      const s = get();
      if (s.projectSlug !== projectSlug || s.error || s.staleConflict) return;
      set({ mode: 'raw', dirtyRawDraft: undefined });
    },

    setMode(mode) {
      // The form would show a broken file as empty keys — it waits until a read finds it fixed.
      if (mode === 'form' && get().parseError) return;
      set({ mode });
    },

    patchKey(path, value) {
      // Optimistic local update so the widget reflects the change immediately.
      set((s) => ({
        knownKeys: setAtPath(s.knownKeys as Record<string, unknown>, path, value) as BmadCoreConfigKnownKeys,
        isSaving: true,
        error: undefined,
      }));
      pendingOps.set(path.join('.'), { path, value });
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = undefined;
      if (holding) return;
      debounceTimer = setTimeout(() => {
        void flushPending();
      }, DEBOUNCE_MS);
    },

    holdPending() {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      if (pendingOps.size === 0) return false;
      holding = true;
      return true;
    },

    async releasePending() {
      holding = false;
      await flushPending();
    },

    async writeRaw(edited) {
      const { projectSlug, rawContent } = get();
      if (!projectSlug) return;
      // In the file's own line breaks — the "overwrite" retry resends this same text.
      const draft = withFileLineBreaks(edited, rawContent);
      set({ isSaving: true, error: undefined });
      const written = await serializeWrite(async () => {
        try {
          const res = await writeRawBmadConfig(projectSlug, draft, generationOf(get()));
          if (get().projectSlug === projectSlug) {
            set({ mtime: res.mtime, version: res.version, rawContent: draft, dirtyRawDraft: undefined });
          }
          return { mtime: res.mtime, version: res.version };
        } catch (err) {
          if (get().projectSlug !== projectSlug) return undefined;
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            set({ staleConflict: { ...staleCurrentOf(err), pendingRaw: draft } });
            return undefined;
          }
          set({ error: toStoreError(err) });
          return undefined;
        } finally {
          settleSaving();
        }
      });
      // Re-load so the form partition reflects the raw edit on next form toggle.
      if (written !== undefined && get().projectSlug === projectSlug) await get().load(projectSlug);
    },

    setDirtyRawDraft(draft) {
      // Text back to the file as last read is no edit — nothing to confirm or keep (RU-11.2 v2 #31).
      // A CRLF file compares in the form the editor hands its text back in.
      const { rawContent } = get();
      const asEdited = rawContent === undefined ? undefined : asEditorText(rawContent);
      set({ dirtyRawDraft: draft === rawContent || draft === asEdited ? undefined : draft });
    },

    handleExternalChange(payload, projectSlug) {
      const slug = projectSlug ?? get().projectSlug;
      if (!slug) return;
      if (payload.projectSlug && payload.projectSlug !== slug) return;
      if (payload.path !== BMAD_CONFIG_EXTERNAL_PATH) return;
      // Flag it — the panel surfaces a "file changed externally, reload?" banner.
      set({ externalChangePending: true });
    },

    async resolveStale(action) {
      const { projectSlug, staleConflict } = get();
      if (!projectSlug || !staleConflict) return;
      if (action === 'reload') {
        takePendingOps();
        set({ staleConflict: undefined });
        await get().load(projectSlug);
        return;
      }
      // overwrite — retry the captured write using the server's current mtime AND content
      // version (RU-15.1 v2 #3): it overwrites what the conflict named, not a write after it.
      // It ends the way any save ends (RU-11.2 v2 #30): a new conflict asks again, another
      // failure shows the disk, and success re-reads — a form write only patched its own keys
      // onto a file someone else changed, so the form must show that file now.
      set({ staleConflict: undefined, isSaving: true });
      const onDisk: BmadConfigGeneration = { mtime: staleConflict.currentMtime, version: staleConflict.currentVersion };
      let failed = false;
      const written = await serializeWrite(async () => {
        try {
          if (staleConflict.pendingRaw !== undefined) {
            const res = await writeRawBmadConfig(projectSlug, staleConflict.pendingRaw, onDisk);
            if (get().projectSlug === projectSlug) set({ mtime: res.mtime, version: res.version });
            return { mtime: res.mtime, version: res.version };
          }
          if (staleConflict.pendingOps) {
            const res = await patchBmadConfig(projectSlug, staleConflict.pendingOps, onDisk);
            if (get().projectSlug === projectSlug) set({ mtime: res.mtime, version: res.version, error: undefined });
            return { mtime: res.mtime, version: res.version };
          }
          return undefined;
        } catch (err) {
          if (get().projectSlug !== projectSlug) return undefined;
          if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
            const conflict: StaleConflict = staleConflict.pendingRaw !== undefined
              ? { ...staleCurrentOf(err), pendingRaw: staleConflict.pendingRaw }
              : { ...staleCurrentOf(err), pendingOps: [...(staleConflict.pendingOps ?? []), ...takePendingOps()] };
            set({ staleConflict: conflict });
            return undefined;
          }
          set({ error: toStoreError(err) });
          failed = true;
          return undefined;
        } finally {
          settleSaving();
        }
      });
      if (get().projectSlug !== projectSlug) return;
      if (written !== undefined) {
        await get().load(projectSlug);
      } else if (failed && staleConflict.pendingRaw === undefined) {
        // A refused form edit is not on disk, so the form goes back to what is (the Raw draft,
        // by contrast, stays in the editor to fix and save again).
        await showDiskAfterFailure(projectSlug);
      }
    },

    clearError() {
      set({ error: undefined });
    },

    reset() {
      // Leaving the panel sends the edit still waiting (held or not) instead of dropping it.
      const state = get();
      const { projectSlug } = state;
      const ops = takePendingOps();
      if (projectSlug && ops.length > 0) sendDetached(projectSlug, ops, generationOf(state));
      set({
        projectSlug: undefined,
        rawContent: undefined,
        mtime: undefined,
        version: undefined,
        knownKeys: {},
        unknownKeys: {},
        parseError: undefined,
        isLoading: false,
        error: undefined,
        mode: 'form',
        dirtyRawDraft: undefined,
        isSaving: false,
        staleConflict: undefined,
        externalChangePending: false,
      });
    },
  };
});

// A Raw draft, or form edits still queued behind the debounce, exist only in this tab until written.
registerUnsavedEditProbe(() => {
  const { dirtyRawDraft, isSaving } = useBmadCoreConfigStore.getState();
  return dirtyRawDraft !== undefined || isSaving;
});
