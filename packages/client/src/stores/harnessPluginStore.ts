/**
 * Story 28.1: Harness plugin store.
 *
 * Holds the list of plugin cards rendered by the "Harness Workbench →
 * Plugins" panel, plus the settings.json mtime used for optimistic
 * concurrency on toggle writes. External-change events (the user scope's
 * four tracked paths, and the current project's settings files that decide
 * its project installs) are funnelled through `handleExternalChange`, which
 * refetches the card list.
 */

import { create } from 'zustand';
import type {
  HarnessEngineSkippedFile,
  HarnessEnabledPluginsFormat,
  HarnessExternalChangeEvent,
  HarnessPluginCard,
  HarnessPluginSettingsLayer,
} from '@hammoc/shared';
import { ApiError } from '../services/api/client';
import { listPlugins, togglePlugin } from '../services/api/harnessPluginsApi';

interface HarnessPluginStoreState {
  cards: HarnessPluginCard[];
  enabledPluginsFormat: HarnessEnabledPluginsFormat;
  currentProjectPath?: string;
  settingsMtime?: string;
  /** RU-15.1 v2 #3: content version of ~/.claude/settings.json, sent beside `settingsMtime`. */
  settingsVersion?: string;
  /** Settings files the engine skips — comments / trailing commas (RU-10.1.2 v2 #18). */
  engineSkipped: HarnessEngineSkippedFile[];
  /** Settings paths that are not files — a folder in their place (RU-10.1.2 v2 verify25 #33). */
  notAFile: string[];
  /**
   * Slug threaded through the most recent `load` call. Used by
   * `handleExternalChange` to refetch with the correct project context so AC3
   * gating stays stable after external file changes.
   */
  lastProjectSlug?: string;
  isLoading: boolean;
  /** The list read's failure — each read re-judges it. */
  error?: { code: string; message: string };
  /**
   * A toggle's failure notice. Kept apart from `error` so a background re-read (an
   * external-change refetch) neither wipes a notice the user has not seen yet nor treats
   * it as a failed read that empties the cards; the next toggle replaces it (RU-11.1.2 #31).
   */
  actionError?: { code: string; message: string };
  /** True when a toggle write succeeded — used by the UI to show the "applies to new sessions" banner until dismissed. */
  bannerVisible: boolean;

  load(projectSlug?: string): Promise<void>;
  /**
   * `settingsScope` names the toggled card's settings layer — the file whose value
   * decides the plugin, or (none deciding) the card's install file when the same
   * plugin has a user and a project install (one card each).
   */
  toggle(key: string, enabled: boolean, projectSlug?: string, settingsScope?: HarnessPluginSettingsLayer): Promise<void>;
  handleExternalChange(payload: HarnessExternalChangeEvent): void;
  /**
   * The person rewrote a skipped settings file in the engine's format — a toggle
   * notice refused for that reason no longer holds; others stay (RU-11.1.2 v2 #42).
   */
  clearEngineUnreadableNotice(): void;
  dismissBanner(): void;
  reset(): void;
}

// Each list read is numbered; only the latest one's answer lands — a slower answer for the
// project left behind, or for an older read, would put stale cards and mtimes on screen
// (RU-11.1.2 #14).
let loadSeq = 0;

/** A project install's on/off lives in the project's own settings files (RU-11.1.2 #18). */
function pathMatchesProjectSettings(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return normalized === 'settings.json' || normalized === 'settings.local.json';
}

function pathMatchesTrackedFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized === 'plugins/installed_plugins.json') return true;
  if (normalized === 'plugins/known_marketplaces.json') return true;
  if (normalized === 'settings.json') return true;
  if (/^plugins\/marketplaces\/[^/]+\/\.claude-plugin\/marketplace\.json$/.test(normalized)) return true;
  return false;
}

export const useHarnessPluginStore = create<HarnessPluginStoreState>((set, get) => ({
  cards: [],
  enabledPluginsFormat: 'object',
  engineSkipped: [],
  notAFile: [],
  isLoading: false,
  bannerVisible: false,

  async load(projectSlug?: string) {
    // Stale-while-revalidate: keep cached cards on screen when re-entering the
    // panel for the same project; only show the loading skeleton on first load,
    // project change, or recovery from an error. The server response always
    // refreshes `settingsMtime` so STALE_WRITE recovery still works after a
    // background revalidation.
    const seq = ++loadSeq;
    const state = get();
    const isWarmCache = state.lastProjectSlug === projectSlug && !state.error;
    if (isWarmCache) {
      set({ error: undefined, lastProjectSlug: projectSlug });
    } else {
      set({
        cards: [],
        enabledPluginsFormat: 'object',
        currentProjectPath: undefined,
        settingsMtime: undefined,
        settingsVersion: undefined,
        engineSkipped: [],
        notAFile: [],
        isLoading: true,
        error: undefined,
        // Another project's notice does not belong on this one's list.
        ...(state.lastProjectSlug !== projectSlug ? { actionError: undefined } : {}),
        lastProjectSlug: projectSlug,
      });
    }
    try {
      const res = await listPlugins(projectSlug);
      if (seq !== loadSeq) return;
      set({
        cards: res.cards,
        enabledPluginsFormat: res.enabledPluginsFormat,
        currentProjectPath: res.currentProjectPath,
        // Reseed the mtime on every load so a STALE_WRITE recovery never
        // retries with the stale value — the next toggle will carry the
        // authoritative mtime the server just returned.
        settingsMtime: res.settingsMtime,
        settingsVersion: res.settingsVersion,
        engineSkipped: res.engineSkipped ?? [],
        notAFile: res.notAFile ?? [],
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

  async toggle(key: string, enabled: boolean, projectSlug?: string, settingsScope?: HarnessPluginSettingsLayer) {
    const state = get();
    const isTarget = (c: HarnessPluginCard) =>
      c.key === key && (settingsScope === undefined || c.settingsScope === settingsScope);
    // Optimistic flip of every card of the key — the engine merges the settings
    // files per key, so all its cards share one state (RU-10.1.2 #13).
    const prevCards = state.cards;
    const nextCards = prevCards.map((c) => (c.key === key ? { ...c, enabled } : c));
    set({ cards: nextCards, actionError: undefined });

    // The card's own settingsMtime is the right STALE_WRITE check value:
    // user-scope cards track ~/.claude/settings.json mtime, project-scope
    // cards track <project>/.claude/settings.json mtime. Falling back to the
    // store-level settingsMtime (user mtime) preserves behavior for older
    // shapes / empty-catalog states.
    const targetCard = prevCards.find(isTarget);
    const expectedMtime = targetCard?.settingsMtime ?? state.settingsMtime;
    // RU-15.1 v2 #3: the content version read with that mtime (absent from an older server).
    const expectedVersion = targetCard ? targetCard.settingsVersion : state.settingsVersion;
    const targetSettingsScope = targetCard?.settingsScope ?? 'user';

    try {
      const res = await togglePlugin(
        { key, enabled, expectedMtime, ...(expectedVersion !== undefined ? { expectedVersion } : {}), ...(targetCard?.settingsScope ? { settingsScope: targetCard.settingsScope } : {}) },
        projectSlug,
      );
      // Bump every card sharing the same settings file to the new mtime so
      // subsequent toggles do not race ahead with a stale value.
      set((s) => ({
        cards: s.cards.map((c) =>
          c.settingsScope === targetSettingsScope ? { ...c, settingsMtime: res.mtime, settingsVersion: res.version } : c,
        ),
        settingsMtime: targetSettingsScope === 'user' ? res.mtime : s.settingsMtime,
        settingsVersion: targetSettingsScope === 'user' ? res.version : s.settingsVersion,
        enabledPluginsFormat: res.appliedFormat,
        bannerVisible: true,
      }));
      // Which file decides each card can move with the write (a removed key hands
      // the say to a lower file) — the server's list is the authority on it.
      await get().load(projectSlug);
    } catch (err) {
      // Revert only this toggle's optimistic flip — a whole-list snapshot from before the
      // request would also undo another toggle that succeeded meanwhile (RU-11.1.2 #17).
      set((s) => ({
        cards: s.cards.map((c) => (c.key === key && c.enabled === enabled ? { ...c, enabled: !enabled } : c)),
      }));
      if (err instanceof ApiError && err.code === 'HARNESS_STALE_WRITE') {
        // Sync with the authoritative mtime before surfacing a transient
        // notice — the UI will see fresh data on the next render.
        await get().load(projectSlug);
        set({ actionError: { code: err.code, message: err.message } });
        return;
      }
      set({ actionError: { code: toErrorCode(err), message: toErrorMessage(err) } });
    }
  },

  handleExternalChange(payload: HarnessExternalChangeEvent) {
    if (payload.scope === 'project') {
      if (!payload.projectSlug || payload.projectSlug !== get().lastProjectSlug) return;
      if (!pathMatchesProjectSettings(payload.path)) return;
    } else if (payload.scope !== 'user' || !pathMatchesTrackedFile(payload.path)) {
      return;
    }
    // Refetch with the last-known project slug so AC3 gating (which depends
    // on `currentProjectPath` resolved from the slug) does not regress to
    // "other project only" after an external file change.
    void get().load(get().lastProjectSlug);
  },

  clearEngineUnreadableNotice() {
    if (get().actionError?.code === 'HARNESS_ENGINE_UNREADABLE') set({ actionError: undefined });
  },

  dismissBanner() {
    set({ bannerVisible: false });
  },

  reset() {
    loadSeq += 1;
    set({
      cards: [],
      enabledPluginsFormat: 'object',
      currentProjectPath: undefined,
      settingsMtime: undefined,
      settingsVersion: undefined,
      engineSkipped: [],
      notAFile: [],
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
