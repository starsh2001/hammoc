/**
 * Story 30.1 (Task 3): client store for harness share-scope verdicts.
 *
 * Owns two pieces of state:
 *   - `mode`  — Mode A / Mode B classification for the project as a whole
 *   - `cards` — per-path verdict (`shared` / `local` / `fullyIgnored`) for
 *               every harness file the panels know about
 *
 * `handleExternalChange` is the bridge from the existing `harness:external-change`
 * socket event (Story 28.0.5) — when the discriminated path `'../.gitignore'`
 * arrives the entire scope is recomputed because every other verdict depends
 * on `.gitignore`. Other harness file changes (created/deleted) re-evaluate
 * just that single path so the badge tracks file-creation flows like the
 * Task 6.4 auto-`*.local.*` sibling generation.
 */

import { create } from 'zustand';
import type { HarnessExternalChangeEvent, ShareMode, ShareScope } from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { fetchShareScope } from '../services/api/harnessShareScopeApi';

/**
 * Default path set evaluated by the workbench. Every `.gitignore` reload
 * fetches verdicts for these paths so the share badge can render
 * synchronously across the Task 5 panels without per-card round trips.
 *
 * Panels that hold dynamic file lists (e.g. agents, commands, skills) call
 * `evaluateMore()` with their actual paths after their own load completes.
 */
const PROBE_PATHS: readonly string[] = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/.mcp.json',
  '.mcp.json',
  '.claude/CLAUDE.md',
  'CLAUDE.md',
];

const GITIGNORE_DISCRIMINATOR = '../.gitignore';

/**
 * A project watcher event's path as the project-relative paths the share-scope
 * API (and every badge key) takes. The watcher reports `.claude/` entries
 * relative to `.claude/`, the project-root siblings with a `../` mark, and
 * `.mcp.json` bare — which stands for the root file and `.claude/.mcp.json`
 * alike. Sent as-is, `../CLAUDE.md` asked about a path outside the project and
 * `agents/x.md` about the wrong file (RU-11.3 v2 verify11 #33).
 */
function eventPathToProjectPaths(eventPath: string): string[] {
  if (eventPath.startsWith('../')) return [eventPath.slice('../'.length)];
  if (eventPath === '.mcp.json') return ['.mcp.json', '.claude/.mcp.json'];
  return [`.claude/${eventPath}`];
}

interface ShareScopeStoreState {
  mode: ShareMode;
  cards: Record<string, ShareScope>;
  isLoading: boolean;
  error: string | null;
  /** Tracked so the prefetch callback can detect slug switches. */
  lastProjectSlug?: string;

  load(projectSlug: string): Promise<void>;
  /** Evaluate additional paths and merge them into `cards`. */
  evaluateMore(projectSlug: string, paths: string[]): Promise<void>;
  /** Lookup a single path's verdict without subscribing the whole tree. */
  getScope(path: string): ShareScope | undefined;
  /**
   * Re-read every known verdict and the Mode — `.gitignore` changed. Also called
   * after the workbench appends a pattern itself: the watcher drops that write,
   * so no event comes (RU-11.3 v2 #14).
   */
  reloadAll(projectSlug: string): Promise<void>;
  /** Wired to `harness:external-change` — see file header for the reload rules. */
  handleExternalChange(payload: HarnessExternalChangeEvent, projectSlug: string): void;
  reset(): void;
}

function knownPathsForProject(state: ShareScopeStoreState): string[] {
  const known = Object.keys(state.cards);
  if (known.length === 0) return [...PROBE_PATHS];
  // `Set` dedupe protects against the probe paths overlapping with paths the
  // panels added via `evaluateMore`.
  return Array.from(new Set([...PROBE_PATHS, ...known]));
}

// Every verdict depends on the project's `.gitignore`, so an answer only lands while
// its project is still the current one — a slower answer for the project left
// behind would set this project's Mode banner and badges (RU-11.3 v2 #13). Full
// reads (`load` / `reloadAll`) are numbered too: an older one's answer is dropped
// once a newer one started.
let fullReadSeq = 0;

export const useHarnessShareScopeStore = create<ShareScopeStoreState>((set, get) => ({
  mode: 'unknown',
  cards: {},
  isLoading: false,
  error: null,

  async load(projectSlug) {
    const seq = ++fullReadSeq;
    // A switch of project drops the other project's verdicts at once.
    const switched = get().lastProjectSlug !== projectSlug;
    set({
      isLoading: true,
      error: null,
      lastProjectSlug: projectSlug,
      ...(switched ? { mode: 'unknown' as ShareMode, cards: {} } : {}),
    });
    try {
      const result = await fetchShareScope(projectSlug, [...PROBE_PATHS]);
      if (seq !== fullReadSeq) return;
      set({
        mode: result.mode,
        cards: result.cards,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      if (seq !== fullReadSeq) return;
      const message = err instanceof ApiError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
      // On error, leave the existing `cards` alone (the UI prefers stale
      // verdicts to flickering empty badges) and fall back to `unknown` mode.
      set((s) => ({
        mode: s.cards && Object.keys(s.cards).length > 0 ? s.mode : 'unknown',
        isLoading: false,
        error: message,
      }));
    }
  },

  async evaluateMore(projectSlug, paths) {
    const newPaths = paths.filter((p) => !(p in get().cards));
    if (newPaths.length === 0) return;
    try {
      const result = await fetchShareScope(projectSlug, newPaths);
      if (get().lastProjectSlug !== projectSlug) return;
      set((s) => ({ cards: { ...s.cards, ...result.cards }, mode: result.mode }));
    } catch {
      // Silent — leave existing cards intact. Caller (panel mount) can retry.
    }
  },

  async reloadAll(projectSlug) {
    const seq = ++fullReadSeq;
    const reload = await fetchShareScope(projectSlug, knownPathsForProject(get()));
    if (seq !== fullReadSeq || get().lastProjectSlug !== projectSlug) return;
    set({ mode: reload.mode, cards: reload.cards });
  },

  getScope(path) {
    return get().cards[path];
  },

  handleExternalChange(payload, projectSlug) {
    if (payload.scope !== 'project' || payload.projectSlug !== projectSlug) return;

    // `.gitignore` change → recompute the entire share-scope (every verdict
    // depends on it). This is the only path that requires a full reload.
    if (payload.path === GITIGNORE_DISCRIMINATOR) {
      void get().reloadAll(projectSlug);
      return;
    }

    // Other harness files: only re-evaluate the single path. This catches
    // flows like Task 6.4 ("Move to local") that just created a new
    // `*.local.json` sibling — the new file needs its badge immediately.
    if (payload.type === 'created' || payload.type === 'modified' || payload.type === 'deleted') {
      void (async () => {
        try {
          const result = await fetchShareScope(projectSlug, eventPathToProjectPaths(payload.path));
          if (get().lastProjectSlug !== projectSlug) return;
          set((s) => ({
            cards: { ...s.cards, ...result.cards },
            // Defer mode updates to the canonical reload path — recomputing
            // mode from a single-path query is wasteful and also redundant.
            mode: s.mode,
          }));
        } catch {
          // Silent — drop the event; next manual reload will recover.
        }
      })();
    }
  },

  reset() {
    fullReadSeq += 1;
    set({ mode: 'unknown', cards: {}, isLoading: false, error: null, lastProjectSlug: undefined });
  },
}));
