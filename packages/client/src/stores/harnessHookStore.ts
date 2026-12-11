/**
 * Story 28.4: Harness Hook store.
 *
 * Holds the merged 9-event card map for the "Harness Workbench → Hook" panel
 * and the cached spike result (`promptTypeSupport`) plus the two-file
 * STALE_WRITE guard data (`backupMtimeByScope`).
 *
 * Editing happens directly in HookEditor (300ms debounce) — the store is
 * only responsible for list state, copy orchestration, the AC5 toggle helper
 * (which auto-fills the two mtime guards), and the freshSpawn banner.
 */

import { create } from 'zustand';
import type {
  HarnessExternalChangeEvent,
  HarnessHookCard,
  HarnessHookCopyRequest,
  HarnessHookCopyResponse,
  HarnessHookEvent,
  HarnessHookListResponse,
  HarnessHookMalformedEntry,
  HarnessEngineSkippedFile,
  HarnessLocalBackupNotOwned,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { copyHook, listHooks, updateHook } from '../services/api/harnessHooksApi';

interface HarnessHookStoreState {
  cardsByEvent: HarnessHookListResponse['cardsByEvent'];
  malformed: HarnessHookMalformedEntry[];
  /** Engine-read files the engine skips — comments / trailing commas (RU-10.1.2 v2 #18). */
  engineSkipped: HarnessEngineSkippedFile[];
  /** This project's local-only backup folder when it is not known to be its own (RU-10.1.2 v2 #29). */
  localBackupNotOwned: HarnessLocalBackupNotOwned | null;
  promptTypeSupport: HarnessHookListResponse['promptTypeSupport'];
  /** S3 — backup file mtimes for the AC5 two-file STALE_WRITE guard. */
  backupMtimeByScope: HarnessHookListResponse['backupMtimeByScope'];
  /** RU-15.1 v2 #3 — the backup files' content versions, sent beside their mtimes. */
  backupVersionByScope: NonNullable<HarnessHookListResponse['backupVersionByScope']>;
  lastProjectSlug?: string;
  isLoading: boolean;
  /** The list read's failure — each read re-judges it. */
  error?: { code: string; message: string; details?: Record<string, unknown> };
  /**
   * A toggle's or copy's failure notice. Kept apart from `error` so a background re-read
   * (an external-change refetch) neither wipes a notice the user has not seen yet nor
   * treats it as a failed read that empties the cards; the next toggle or copy replaces
   * it (RU-11.1.2 #31).
   */
  actionError?: { code: string; message: string; details?: Record<string, unknown> };
  /** AC5 — toggle takes effect on next user message; banner asks user to start a fresh session. */
  bannerVisible: boolean;

  load(projectSlug?: string): Promise<void>;
  copy(req: HarnessHookCopyRequest): Promise<HarnessHookCopyResponse>;
  /** AC5 toggle helper — auto-fills the card's and the backup's mtime + content version guards. */
  toggleEnabled(card: HarnessHookCard, nextEnabled: boolean): Promise<void>;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  /**
   * The person rewrote a skipped settings file in the engine's format — a toggle or
   * copy notice refused for that reason no longer holds; others stay (RU-11.1.2 v2 #42).
   */
  clearEngineUnreadableNotice(): void;
  showFreshSpawnBanner(): void;
  dismissBanner(): void;
  reset(): void;
}

// The files the hook list reads: user/project `settings.json`, the project's local-scope
// `settings.local.json`, and the backups of turned-off hooks — a local one lives under
// `~/.claude/local-disabled/<slug>/` (SR-C v2 #8).
const TRACKED_FILE_PATTERNS: RegExp[] = [
  /^settings\.json$/,
  /^settings\.local\.json$/,
  /^hooks\.disabled\.json$/,
  /^local-disabled\/[^/]+\/hooks\.disabled\.json$/,
];

function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return TRACKED_FILE_PATTERNS.some((re) => re.test(normalized));
}

// Each list read is numbered; only the latest one's answer lands — a slower answer for the
// project left behind, or for an older read, would put stale cards and mtimes on screen
// (RU-11.1.2 #14).
let loadSeq = 0;

function emptyCardsByEvent(): HarnessHookListResponse['cardsByEvent'] {
  const out: Partial<Record<HarnessHookEvent, HarnessHookCard[]>> = {};
  for (const e of HARNESS_HOOK_EVENTS) out[e] = [];
  return out as HarnessHookListResponse['cardsByEvent'];
}

export const useHarnessHookStore = create<HarnessHookStoreState>((set, get) => ({
  cardsByEvent: emptyCardsByEvent(),
  malformed: [],
  engineSkipped: [],
  localBackupNotOwned: null,
  promptTypeSupport: 'unknown',
  backupMtimeByScope: {},
  backupVersionByScope: {},
  isLoading: false,
  bannerVisible: false,

  async load(projectSlug?: string) {
    // Stale-while-revalidate: keep the previous 9-event card map on screen when
    // re-entering the panel for the same project. Only show the skeleton on
    // first load, project change, or recovery from an error.
    const seq = ++loadSeq;
    const state = get();
    const isWarmCache = state.lastProjectSlug === projectSlug && !state.error;
    if (isWarmCache) {
      set({ error: undefined, lastProjectSlug: projectSlug });
    } else {
      set({
        cardsByEvent: emptyCardsByEvent(),
        malformed: [],
        engineSkipped: [],
        localBackupNotOwned: null,
        promptTypeSupport: 'unknown',
        backupMtimeByScope: {},
        backupVersionByScope: {},
        isLoading: true,
        error: undefined,
        // Another project's notice does not belong on this one's list.
        ...(state.lastProjectSlug !== projectSlug ? { actionError: undefined } : {}),
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res = await listHooks(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cardsByEvent: res.cardsByEvent,
        malformed: res.malformed,
        engineSkipped: res.engineSkipped ?? [],
        localBackupNotOwned: res.localBackupNotOwned ?? null,
        promptTypeSupport: res.promptTypeSupport,
        backupMtimeByScope: res.backupMtimeByScope ?? {},
        backupVersionByScope: res.backupVersionByScope ?? {},
        isLoading: false,
      });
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

  async copy(req: HarnessHookCopyRequest): Promise<HarnessHookCopyResponse> {
    set({ actionError: undefined });
    try {
      const res = await copyHook(req);
      // A copied hook takes effect from the next user message, as a toggled one does (RU-11.1.2 #23).
      if (!res.skipped) get().showFreshSpawnBanner();
      await get().load(get().lastProjectSlug);
      return res;
    } catch (err) {
      set({
        actionError: {
          code: toErrorCode(err),
          message: toErrorMessage(err),
          details: toErrorDetails(err),
        },
      });
      throw err;
    }
  },

  async toggleEnabled(card: HarnessHookCard, nextEnabled: boolean): Promise<void> {
    if (card.scope === 'plugin') {
      throw new Error('plugin-scope hooks are read-only');
    }
    set({ actionError: undefined });
    const scope = card.scope as 'project' | 'user' | 'local';
    const expectedBackupMtime = get().backupMtimeByScope[scope];
    const expectedBackupVersion = get().backupVersionByScope[scope];
    try {
      // RU-15.1 v2 #3: each mtime goes with the content version read beside it
      // (absent from an older server — the mtime alone then guards, as before).
      const res = await updateHook(card, {
        enabled: nextEnabled,
        expectedMtime: card.mtime,
        expectedBackupMtime,
        ...(card.version !== undefined ? { expectedVersion: card.version } : {}),
        ...(expectedBackupVersion !== undefined ? { expectedBackupVersion } : {}),
      });
      // Persist new backup mtime + version so the next toggle has a fresh guard.
      if (res.backupMtime !== undefined) {
        set((state) => ({
          backupMtimeByScope: {
            ...state.backupMtimeByScope,
            [scope]: res.backupMtime,
          },
          backupVersionByScope: {
            ...state.backupVersionByScope,
            [scope]: res.backupVersion,
          },
        }));
      }
      get().showFreshSpawnBanner();
      await get().load(get().lastProjectSlug);
    } catch (err) {
      // A STALE refusal leaves no notice: the caller re-reads the list and the user toggles
      // again, as on the MCP panel — the server's wording names the editors' reload and
      // overwrite buttons, which this panel lacks (RU-11.1.2 #31).
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') throw err;
      set({
        actionError: {
          code: toErrorCode(err),
          message: toErrorMessage(err),
          details: toErrorDetails(err),
        },
      });
      throw err;
    }
  },

  handleExternalChange(payload: HarnessExternalChangeEvent) {
    if (payload.scope !== 'user' && payload.scope !== 'project') return;
    if (!pathMatchesTrackedFile(payload.path)) return;
    void get().load(get().lastProjectSlug);
  },

  clearEngineUnreadableNotice() {
    if (get().actionError?.code === 'HARNESS_ENGINE_UNREADABLE') set({ actionError: undefined });
  },

  showFreshSpawnBanner() {
    set({ bannerVisible: true });
  },

  dismissBanner() {
    set({ bannerVisible: false });
  },

  reset() {
    loadSeq += 1;
    set({
      cardsByEvent: emptyCardsByEvent(),
      malformed: [],
      engineSkipped: [],
      localBackupNotOwned: null,
      promptTypeSupport: 'unknown',
      backupMtimeByScope: {},
      backupVersionByScope: {},
      lastProjectSlug: undefined,
      isLoading: false,
      error: undefined,
      actionError: undefined,
      bannerVisible: false,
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
