/**
 * Story 28.6: Harness sub-agent store.
 *
 * Holds the merged card list of `.claude/agents/*.md` files for the Harness
 * Workbench "Agents" panel. Editing happens directly in `AgentEditor` (300ms
 * debounce); the store is only responsible for list state and copy
 * orchestration.
 *
 * Differences from 28.5 (commands):
 *   - no `paletteVisibleCount` (agents are not exposed via the chat slash palette)
 *   - no `copyDirectory` (single-file copy only — flat-only directory)
 *   - no `invalidateSlashCommandsCache` calls (agents are Task-tool-only)
 */

import { create } from 'zustand';
import type {
  HarnessAgentCard,
  HarnessAgentCopyRequest,
  HarnessAgentCopyResponse,
  HarnessAgentListResponse,
  HarnessAgentMalformedEntry,
  HarnessExternalChangeEvent,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { copyAgent, listAgents } from '../services/api/harnessAgentsApi';

interface HarnessAgentStoreState {
  cards: HarnessAgentCard[];
  malformed: HarnessAgentMalformedEntry[];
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
  copy(req: HarnessAgentCopyRequest): Promise<HarnessAgentCopyResponse>;
  /**
   * Shows a copy failure under the list. Only the panel knows whether a dialog asked for
   * the attempt — a failure there stays in that dialog (RU-11.1.1 v2 verify21 new-B).
   */
  reportCopyFailure(err: unknown): void;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  reset(): void;
}

/**
 * Tracked path patterns — only `.claude/agents/<file>.md` (flat-only) match.
 * Subdirectory paths are intentionally rejected per AC1.a.
 */
const TRACKED_FILE_PATTERNS: RegExp[] = [/^agents\/[^/]+\.md$/];

function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return TRACKED_FILE_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Bumped by every `load` and `reset` — an answer for an older request (another
 * project, or a read overtaken by a newer one) is dropped (RU-11.1.1 v2 #13).
 */
let loadSeq = 0;

export const useHarnessAgentStore = create<HarnessAgentStoreState>((set, get) => ({
  cards: [],
  malformed: [],
  loaded: false,
  isLoading: false,

  async load(projectSlug?: string) {
    const seq = ++loadSeq;
    // Stale-while-revalidate: keep cached cards on screen when re-entering the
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
        loaded: false,
        isLoading: true,
        error: undefined,
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res: HarnessAgentListResponse = await listAgents(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cards: res.cards,
        malformed: res.malformed,
        loaded: true,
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

  async copy(req: HarnessAgentCopyRequest): Promise<HarnessAgentCopyResponse> {
    set({ error: undefined });
    // A failure is not recorded here: a secret question opens the panel's dialog (RU-11.1.1
    // v2 #23), and a refusal of a dialog's answer shows in that dialog (verify21 new-B).
    const res = await copyAgent(req);
    const slug = get().lastProjectSlug;
    await get().load(slug);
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

  handleExternalChange(payload: HarnessExternalChangeEvent) {
    if (payload.scope !== 'user' && payload.scope !== 'project') return;
    if (!pathMatchesTrackedFile(payload.path)) return;
    void (async () => {
      const slug = get().lastProjectSlug;
      await get().load(slug);
    })();
  },

  reset() {
    loadSeq += 1;
    set({
      cards: [],
      malformed: [],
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
