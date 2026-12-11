/**
 * Story 28.2: Harness skill store.
 *
 * Holds the merged 3-source card list for the "Harness Workbench → Skills"
 * panel and the in-flight error/loading flags. Editing is intentionally NOT
 * routed through the store — the SkillEditor component owns its own
 * draft state and calls `updateSkill`/`writeBundleFile` directly so the
 * store stays small and the editor's debounce loop does not have to
 * round-trip through Zustand selectors. After a successful save the
 * component triggers `load()` on the store to pick up new mtimes / merged
 * source layouts.
 *
 * External-change events come from the existing `harness:external-change`
 * channel introduced in Story 28.0.5. Unlike Story 28.1 (which only
 * subscribes to user scope), the SkillPanel subscribes to both user and
 * project scope, so this store's `pathMatchesTrackedFile` helper accepts
 * both scopes.
 */

import { create } from 'zustand';
import {
  HAMMOC_PLUGIN_KEY,
  type HarnessBundledDisabledSkill,
  type HarnessExternalChangeEvent,
  type HarnessSkillCard,
  type HarnessSkillCopyRequest,
  type HarnessSkillCopyResponse,
  type HarnessSkillMalformedEntry,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { copySkill, listSkills, toggleBundledSkill } from '../services/api/harnessSkillsApi';

interface HarnessSkillStoreState {
  cards: HarnessSkillCard[];
  malformed: HarnessSkillMalformedEntry[];
  /** Story 40.6 (AC5): disabled (undeployed) bundled skills — side channel. */
  bundledDisabled: HarnessBundledDisabledSkill[];
  /** Story 40.6 (AC5): ~/.claude/settings.json mtime — next toggle's ETag. */
  settingsMtime?: string;
  /** RU-15.1 v2 #3: its content version — the other half of the ETag (absent from older servers). */
  settingsVersion?: string;
  /** Slug threaded through the most recent `load` call. */
  lastProjectSlug?: string;
  /**
   * True while the list on screen came from a successful read for `lastProjectSlug`.
   * A cold read (first, project change, reset) clears it with the list; a failed warm
   * read keeps it, since the earlier list stays (RU-11.1.1 v2 verify33 new-A). An empty
   * list that was not read is "unknown", not "none".
   */
  loaded: boolean;
  isLoading: boolean;
  error?: { code: string; message: string };

  load(projectSlug?: string): Promise<void>;
  /** Copies and reloads; a failure is thrown to the caller, which decides where it shows. */
  copy(req: HarnessSkillCopyRequest): Promise<HarnessSkillCopyResponse>;
  toggleBundled(name: string, disabled: boolean): Promise<void>;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  reset(): void;
}

/**
 * Tracks SKILL.md and any file under the four bundle directories. Both user
 * and project scope are watched so external edits to either tree refresh the
 * panel.
 */
function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  if (/^skills\/[^/]+\/SKILL\.md$/.test(normalized)) return true;
  if (/^skills\/[^/]+\/(references|examples|scripts|assets)\/.+/.test(normalized)) return true;
  return false;
}

/**
 * Bumped by every `load` and `reset` — an answer for an older request (another
 * project, or a read overtaken by a newer one) is dropped (RU-11.1.1 v2 #13).
 */
let loadSeq = 0;

export const useHarnessSkillStore = create<HarnessSkillStoreState>((set, get) => ({
  cards: [],
  malformed: [],
  bundledDisabled: [],
  loaded: false,
  isLoading: false,

  async load(projectSlug?: string) {
    const seq = ++loadSeq;
    // Stale-while-revalidate: if the cards on screen were read for the same
    // project, keep them visible and refetch silently in the background.
    // Otherwise (first load, project changed, or recovery from a failed first
    // read) clear stale data and show the loading skeleton.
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
        bundledDisabled: [],
        settingsMtime: undefined,
        settingsVersion: undefined,
        loaded: false,
        isLoading: true,
        error: undefined,
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res = await listSkills(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cards: res.cards,
        malformed: res.malformed,
        bundledDisabled: res.bundledDisabled ?? [],
        // Reseed on every load so STALE_WRITE recovery never retries with a
        // stale value (harnessPluginStore discipline).
        settingsMtime: res.settingsMtime,
        settingsVersion: res.settingsVersion,
        loaded: true,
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

  /**
   * Story 40.6 (AC5): enable/disable one bundled skill. Optimistic move
   * between the card grid and the disabled side list, authoritative reload
   * after the server confirms (the toggle also resyncs the deployed bundle).
   */
  async toggleBundled(name: string, disabled: boolean) {
    const state = get();
    const prevCards = state.cards;
    const prevDisabled = state.bundledDisabled;

    if (disabled) {
      const card = prevCards.find(
        (c) => c.name === name
          && c.sources.some((s) => s.scope === 'plugin' && s.pluginKey === HAMMOC_PLUGIN_KEY),
      );
      set({
        cards: prevCards.filter((c) => c !== card),
        bundledDisabled: [...prevDisabled, { name, description: card?.description }]
          .sort((a, b) => a.name.localeCompare(b.name)),
        error: undefined,
      });
    } else {
      // The re-enabled card reappears with real sources on the post-toggle
      // reload; optimistically just drop it from the disabled list.
      set({
        bundledDisabled: prevDisabled.filter((e) => e.name !== name),
        error: undefined,
      });
    }

    try {
      const res = await toggleBundledSkill({
        name,
        disabled,
        expectedMtime: state.settingsMtime,
        expectedVersion: state.settingsVersion,
      });
      set({ settingsMtime: res.mtime, settingsVersion: res.version });
      await get().load(get().lastProjectSlug);
    } catch (err) {
      // Revert the optimistic move.
      set({ cards: prevCards, bundledDisabled: prevDisabled });
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        // Refresh to the authoritative state, then surface the transient error.
        await get().load(get().lastProjectSlug);
        set({ error: { code: err.code, message: err.message } });
        return;
      }
      set({ error: { code: toErrorCode(err), message: toErrorMessage(err) } });
    }
  },

  async copy(req: HarnessSkillCopyRequest): Promise<HarnessSkillCopyResponse> {
    set({ error: undefined });
    // A failure is thrown, not recorded: the panel shows it as a toast or in the conflict
    // dialog, and the list-error band must not repeat it (RU-11.1.1 v2 verify33 new-A —
    // the agent / command stores' rule since verify21 new-B).
    const res = await copySkill(req);
    // Refetch with the last-known slug so the new card is visible immediately.
    await get().load(get().lastProjectSlug);
    return res;
  },

  handleExternalChange(payload: HarnessExternalChangeEvent) {
    if (payload.scope !== 'user' && payload.scope !== 'project') return;
    if (!pathMatchesTrackedFile(payload.path)) return;
    void get().load(get().lastProjectSlug);
  },

  reset() {
    loadSeq += 1;
    set({
      cards: [],
      malformed: [],
      bundledDisabled: [],
      settingsMtime: undefined,
      settingsVersion: undefined,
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
