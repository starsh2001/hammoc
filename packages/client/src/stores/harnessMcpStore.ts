/**
 * Story 28.3: Harness MCP store.
 *
 * Holds the merged 3-source card list for the "Harness Workbench → MCP"
 * panel along with the cached spike outcomes (`userFileKind` /
 * `disableStrategy`) that drive empty-state and toggle copy in the UI.
 *
 * Editing is intentionally NOT routed through the store — the McpEditor
 * component owns its own draft state and calls the harness MCP API directly
 * so the editor's debounce loop does not have to round-trip through Zustand
 * selectors. After a successful save the component triggers `load()` on the
 * store to pick up new mtimes / merged source layouts.
 *
 * External-change events come from the existing `harness:external-change`
 * channel (Story 28.0.5) — Story 28.3 expands the watcher in
 * fileWatcherService to also cover `<projectRoot>/.mcp.json` (which sits
 * outside `.claude/`). The path matchers below recognise four file forms
 * (`.mcp.json` user, `.mcp.json` project, `settings.json` user,
 * `mcp.disabled.json`) so any edit to those files refreshes the panel.
 */

import { create } from 'zustand';
import type {
  HarnessExternalChangeEvent,
  HarnessMcpCard,
  HarnessMcpCopyRequest,
  HarnessMcpCopyResponse,
  HarnessMcpListResponse,
  HarnessMcpMalformedEntry,
  HarnessEngineSkippedFile,
  HarnessLocalBackupNotOwned,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { copyMcp, listMcps } from '../services/api/harnessMcpsApi';

interface HarnessMcpStoreState {
  cards: HarnessMcpCard[];
  malformed: HarnessMcpMalformedEntry[];
  /** Engine-read files the engine skips — comments / trailing commas (RU-10.1.2 v2 #18). */
  engineSkipped: HarnessEngineSkippedFile[];
  /** This project's local-only backup folder when it is not known to be its own (RU-10.1.2 v2 #29). */
  localBackupNotOwned: HarnessLocalBackupNotOwned | null;
  userFileKind: HarnessMcpListResponse['userFileKind'];
  disableStrategy: HarnessMcpListResponse['disableStrategy'];
  /** Slug threaded through the most recent `load` call. */
  lastProjectSlug?: string;
  isLoading: boolean;
  /** The list read's failure — each read re-judges it. */
  error?: { code: string; message: string };
  /**
   * A copy's failure notice. Kept apart from `error` so a background re-read (an
   * external-change refetch) neither wipes a notice the user has not seen yet nor treats
   * it as a failed read that empties the cards; the next copy replaces it (RU-11.1.2 #31).
   */
  actionError?: { code: string; message: string };
  /**
   * Story 28.3 AC2: Spike A v1.2 결과 fresh-spawn 이므로 토글이 다음 user 메시지부터
   * 적용된다. 토글 직후 inline banner 를 띄워 사용자에게 새 세션 CTA 를 안내한다.
   */
  bannerVisible: boolean;

  load(projectSlug?: string): Promise<void>;
  copy(req: HarnessMcpCopyRequest): Promise<HarnessMcpCopyResponse>;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  /** Drops a copy notice saying a file the engine skips must be rewritten first — once it is (#45). */
  clearEngineUnreadableNotice(): void;
  showFreshSpawnBanner(): void;
  dismissBanner(): void;
  reset(): void;
}

// The files the MCP list reads: `.mcp.json`, `settings.json`, the backups of turned-off
// servers (a local one under `~/.claude/local-disabled/<slug>/`), and the engine's own
// `~/.claude.json` holding the user- and local-scope servers — the user watcher reports
// it as `../.claude.json` (SR-C v2 #8).
const TRACKED_FILE_PATTERNS: RegExp[] = [
  /^\.mcp\.json$/,
  /^settings\.json$/,
  /^mcp\.disabled\.json$/,
  /^local-disabled\/[^/]+\/mcp\.disabled\.json$/,
  /^\.\.\/\.claude\.json$/,
];

// Each list read is numbered; only the latest one's answer lands — a slower answer for the
// project left behind would put its cards (and their projectSlug) under the current
// project (RU-11.1.2 #14).
let loadSeq = 0;

function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return TRACKED_FILE_PATTERNS.some((re) => re.test(normalized));
}

export const useHarnessMcpStore = create<HarnessMcpStoreState>((set, get) => ({
  cards: [],
  malformed: [],
  engineSkipped: [],
  localBackupNotOwned: null,
  userFileKind: 'mcp.json',
  disableStrategy: 'backup',
  isLoading: false,
  bannerVisible: false,

  async load(projectSlug?: string) {
    // Stale-while-revalidate: keep cached cards on screen when re-entering the
    // panel for the same project; only show the loading skeleton on first load,
    // project change, or recovery from an error.
    const seq = ++loadSeq;
    const state = get();
    const isWarmCache = state.lastProjectSlug === projectSlug && !state.error;
    if (isWarmCache) {
      set({ error: undefined, lastProjectSlug: projectSlug });
    } else {
      set({
        cards: [],
        malformed: [],
        engineSkipped: [],
        localBackupNotOwned: null,
        userFileKind: 'mcp.json',
        disableStrategy: 'backup',
        isLoading: true,
        error: undefined,
        // Another project's notice does not belong on this one's list.
        ...(state.lastProjectSlug !== projectSlug ? { actionError: undefined } : {}),
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res = await listMcps(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cards: res.cards,
        malformed: res.malformed,
        engineSkipped: res.engineSkipped ?? [],
        localBackupNotOwned: res.localBackupNotOwned ?? null,
        userFileKind: res.userFileKind,
        disableStrategy: res.disableStrategy,
        isLoading: false,
      });
    } catch (err) {
      if (seq !== loadSeq) return;
      set({
        isLoading: false,
        error: { code: toErrorCode(err), message: toErrorMessage(err) },
      });
    }
  },

  async copy(req: HarnessMcpCopyRequest): Promise<HarnessMcpCopyResponse> {
    set({ actionError: undefined });
    try {
      const res = await copyMcp(req);
      // A copied server takes effect from the next user message, as a toggled one does (RU-11.1.2 #23).
      if (!res.skipped) get().showFreshSpawnBanner();
      // Refetch with the last-known slug so the new card is visible immediately.
      await get().load(get().lastProjectSlug);
      return res;
    } catch (err) {
      set({ actionError: { code: toErrorCode(err), message: toErrorMessage(err) } });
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
      cards: [],
      malformed: [],
      engineSkipped: [],
      localBackupNotOwned: null,
      userFileKind: 'mcp.json',
      disableStrategy: 'backup',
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
