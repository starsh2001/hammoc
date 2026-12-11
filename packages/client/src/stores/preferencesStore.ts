/**
 * Preferences Store - Zustand store for server-persisted user preferences
 *
 * Strategy: Write-through cache
 * - localStorage = fast cache (prevents flash on initial load)
 * - Server = persistent source of truth
 * - Writes: state + localStorage + debounced server PATCH
 * - Reads: localStorage immediately → server fetch in background → reconcile
 */

import { create } from 'zustand';
import { toast } from 'sonner';
import { SUPPORTED_LANGUAGES, type UserPreferences, type SupportedLanguage, type CommandFavoriteEntry } from '@hammoc/shared';
import { preferencesApi } from '../services/api/preferences';
import { debugLogger, setDebugLogLevel } from '../utils/debugLogger';
import { getSocket } from '../services/socket';
import i18n from '../i18n';

const CACHE_KEY = 'hammoc-preferences';
const ONBOARDING_NAME_KEY = 'hammoc-onboarding-display-name';

interface OnboardingNameDraft {
  value: string;
  submitted: boolean;
}

// Only the first-run name is durable before authentication. Session storage
// keeps this draft within the current tab and server origin, not in the
// shared preference cache or a general-purpose offline settings outbox.
function readOnboardingNameDraft(): OnboardingNameDraft | null {
  try {
    const raw = sessionStorage.getItem(ONBOARDING_NAME_KEY);
    const draft = raw ? JSON.parse(raw) : null;
    return draft && typeof draft.value === 'string' && typeof draft.submitted === 'boolean'
      ? { value: draft.value, submitted: draft.submitted }
      : null;
  } catch {
    return null;
  }
}

function writeOnboardingNameDraft(draft: OnboardingNameDraft | null): void {
  try {
    if (draft) sessionStorage.setItem(ONBOARDING_NAME_KEY, JSON.stringify(draft));
    else sessionStorage.removeItem(ONBOARDING_NAME_KEY);
  } catch { /* The in-memory draft still works when storage is unavailable. */ }
}

/** Normalize commandFavorites: convert plain strings to CommandFavoriteEntry objects */
export function normalizeCommandFavorites(
  raw: Array<string | CommandFavoriteEntry> | undefined
): CommandFavoriteEntry[] {
  if (!raw) return [];
  return raw.map((item) =>
    typeof item === 'string' ? { command: item, scope: 'project' } : item
  );
}
const DEBOUNCE_MS = 300;

// localStorage helpers
function readCache(): UserPreferences {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    // Guard the shape, not just the parse: a cached `"null"` parses fine,
    // passes the catch, and then crashes the first render's theme init.
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCache(prefs: UserPreferences): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(prefs));
  } catch {
    // quota exceeded — in-memory state is still updated
  }
}

// Legacy localStorage keys for one-time migration
const LEGACY_KEYS = {
  theme: 'hammoc-theme',
  diffLayout: 'hammoc-diff-layout',
} as const;

const LEGACY_FAVORITES_PREFIX = 'bmad-command-favorites';
const LEGACY_STAR_PREFIX = 'bmad-star-favorites';

function collectLegacyPreferences(): UserPreferences {
  const prefs: UserPreferences = {};

  // Simple global settings
  const theme = localStorage.getItem(LEGACY_KEYS.theme);
  if (theme === 'light' || theme === 'dark') prefs.theme = theme;

  const diffLayout = localStorage.getItem(LEGACY_KEYS.diffLayout);
  if (diffLayout === 'side-by-side' || diffLayout === 'inline') prefs.diffLayout = diffLayout;

  // Collect command favorites from all projects (merge into global list)
  const allFavorites = new Set<string>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(LEGACY_FAVORITES_PREFIX + ':')) {
      try {
        const arr = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(arr)) arr.forEach((c: string) => allFavorites.add(c));
      } catch { /* skip */ }
    }
  }
  if (allFavorites.size > 0) prefs.commandFavorites = [...allFavorites].slice(0, 20);

  // Collect star favorites from all projects (key by agentId only)
  const allStars: Record<string, Set<string>> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(LEGACY_STAR_PREFIX + ':')) {
      // Format: bmad-star-favorites:{projectSlug}:{agentId}
      const parts = key.split(':');
      const agentId = parts.slice(2).join(':'); // agentId may contain colons
      if (!agentId) continue;
      try {
        const arr = JSON.parse(localStorage.getItem(key) || '[]');
        if (!Array.isArray(arr)) continue;
        if (!allStars[agentId]) allStars[agentId] = new Set();
        arr.forEach((c: string) => allStars[agentId].add(c));
      } catch { /* skip */ }
    }
  }
  if (Object.keys(allStars).length > 0) {
    prefs.starFavorites = {};
    for (const [agentId, cmds] of Object.entries(allStars)) {
      prefs.starFavorites[agentId] = [...cmds].slice(0, 10);
    }
  }

  return prefs;
}

interface PreferencesStore {
  preferences: UserPreferences;
  overrides: string[];
  loaded: boolean;
  onboardingNameDraft: OnboardingNameDraft | null;
  setOnboardingNameDraft: (value: string) => void;
  submitOnboardingName: () => void;
  discardOnboardingName: () => void;
  setAuthenticated: (authenticated: boolean) => void;
  init: () => Promise<void>;
  /**
   * Re-read the server's settings after the socket reconnects (SR-D v2 #7): broadcasts sent while
   * this browser was offline are gone, and nothing else would ever bring their values here.
   */
  refresh: () => Promise<void>;
  updatePreference: <K extends keyof UserPreferences>(key: K, value: UserPreferences[K]) => void;
  updatePreferences: (partial: Partial<UserPreferences>) => void;
  /**
   * Switches the UI language. Store, cache and server save happen at once; the returned promise
   * settles when i18next has finished the switch — a not-yet-loaded language becomes current only
   * after its chunk arrives, so text meant for the new language must wait for it (RU-13.2 v2
   * verify29 #35).
   */
  setLanguage: (lang: SupportedLanguage) => Promise<void>;
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: Partial<UserPreferences> = {};
let serverSyncEnabled = false;
let syncGeneration = 0;
let initPromise: Promise<void> | null = null;

/**
 * Keys with a PATCH currently on the wire (ref-counted — overlapping flushes
 * can share keys during retries). The broadcast handler must not let another
 * device's echo overwrite these: the server has not seen our value yet, and
 * since the broadcast excludes this browser, there would be no later
 * correction — the device would stay out of sync until a reload.
 */
const inflightKeys = new Map<string, number>();
let flushRetryCount = 0;
let flushRetryTimer: ReturnType<typeof setTimeout> | null = null;
const FLUSH_MAX_RETRIES = 5;

/**
 * Per key, the flush that carried its latest sent value. A failed flush only
 * re-queues the keys it still owns: if a later flush already carried the key
 * (and succeeded, or will retry itself), re-sending the older value would
 * overwrite the newer one on the server while this screen keeps showing it.
 */
let flushSeq = 0;
const lastFlushOfKey = new Map<string, number>();

/**
 * Keys whose server value another device changed while our PATCH for them was on the wire, mapped
 * to that flush (SR-D v2 #11). The screen keeps our value meanwhile, but whose save the server
 * kept depends on which one reached it last — the broadcast cannot say (the server announces a
 * save before answering it). Once that flush settles, the server's value is read back.
 */
const contestedKeys = new Map<string, number>();

/** Bumped per reconnect re-read; an older re-read answering late is dropped. */
let refreshSeq = 0;

/**
 * A request the server refuses as such (validation, size limit) fails the same
 * way on every retry. 401 (session ended — the next login resends), 408 and 429
 * are not about the values, so they stay retryable like network errors.
 */
function isPermanentRejection(err: unknown): boolean {
  // An HTTP answer (ApiError carries `status`); network failures have none.
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number'
    && status >= 400 && status < 500
    && status !== 401 && status !== 408 && status !== 429;
}

function trackInflight(keys: string[]): void {
  for (const k of keys) inflightKeys.set(k, (inflightKeys.get(k) ?? 0) + 1);
}

function untrackInflight(keys: string[]): void {
  for (const k of keys) {
    const n = (inflightKeys.get(k) ?? 1) - 1;
    if (n <= 0) inflightKeys.delete(k);
    else inflightKeys.set(k, n);
  }
}

function hasLocalWriteInFlight(key: string): boolean {
  return key in pendingPatch || inflightKeys.has(key);
}

/**
 * The language the screen runs in, as a stored value: i18next has already matched the detected
 * one to a supported language (`ko-KR` → `ko`); anything else renders the English fallback.
 */
function displayedLanguage(): SupportedLanguage {
  const lng = i18n.language;
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(lng) ? (lng as SupportedLanguage) : 'en';
}

/**
 * Test seam: clear the module-level write queue/in-flight state between cases.
 * These persist across a store `setState` reset (they are module globals), so
 * a pending debounce from one test would otherwise leak into the next.
 */
export function __resetPreferencesWriteStateForTests(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  if (flushRetryTimer) clearTimeout(flushRetryTimer);
  flushRetryTimer = null;
  flushRetryCount = 0;
  pendingPatch = {};
  watchLeave();
  inflightKeys.clear();
  lastFlushOfKey.clear();
  contestedKeys.clear();
  serverSyncEnabled = false;
  syncGeneration += 1;
  initPromise = null;
}

/**
 * The server rejected these values outright: they leave the queue (merged into
 * later saves they would get every one of those rejected too) and the server's
 * value comes back on screen, unless a newer local write for the key is on its way.
 */
async function revertRejectedFields(keys: string[], seq: number): Promise<void> {
  toast.error(i18n.t('settings:toast.preferenceRejected'));
  await adoptServerValues(keys, seq);
}

/**
 * Put the server's current value of `keys` on screen — the ones flush `seq` still owns (a key
 * written again since then keeps its newer local value).
 */
async function adoptServerValues(keys: string[], seq: number): Promise<void> {
  if (keys.length === 0) return;
  const generation = syncGeneration;
  try {
    const { _overrides: _ignored, ...server } = await preferencesApi.get();
    if (!serverSyncEnabled || generation !== syncGeneration) return;
    const reverted: UserPreferences = { ...usePreferencesStore.getState().preferences };
    for (const key of keys) {
      // Written again since the rejected flush: that newer value stands.
      if (key in pendingPatch || lastFlushOfKey.get(key) !== seq) continue;
      const value = (server as Record<string, unknown>)[key];
      if (value === undefined) delete (reverted as Record<string, unknown>)[key];
      else (reverted as Record<string, unknown>)[key] = value;
    }
    usePreferencesStore.setState({ preferences: reverted });
    writeCache(reverted);
  } catch (err) {
    debugLogger.error('Failed to reload preferences from the server', { error: err instanceof Error ? err.message : String(err) });
  }
}

function flushToServer(options: { keepalive?: boolean } = {}) {
  if (!serverSyncEnabled) return;
  // The page-hide flush cannot wait for init: the page may be going away.
  if (initPromise && !options.keepalive) return;
  if (Object.keys(pendingPatch).length === 0) return;
  // Convert undefined → null so JSON.stringify preserves the "clear this field" signal
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pendingPatch)) {
    patch[k] = v === undefined ? null : v;
  }
  const sentPatch = pendingPatch;
  const keys = Object.keys(sentPatch);
  pendingPatch = {};
  watchLeave();
  const seq = ++flushSeq;
  for (const k of keys) lastFlushOfKey.set(k, seq);
  trackInflight(keys);
  const request = options.keepalive
    ? preferencesApi.update(patch as Partial<UserPreferences>, { keepalive: true })
    : preferencesApi.update(patch as Partial<UserPreferences>);
  request
    .then(() => {
      flushRetryCount = 0;
      const contested = takeContested(keys, seq);
      const owned = contested.filter((k) => !(k in pendingPatch) && lastFlushOfKey.get(k) === seq);
      if (owned.length > 0) void adoptServerValues(owned, seq);
      const draft = usePreferencesStore.getState().onboardingNameDraft;
      if (draft?.submitted && draft.value.trim() === sentPatch.displayName) {
        writeOnboardingNameDraft(null);
        usePreferencesStore.setState({ onboardingNameDraft: null });
      }
    })
    .catch((err) => {
      // A resend lands after the other device's save, so ours stands — nothing left to settle.
      takeContested(keys, seq);
      debugLogger.error('Failed to save preferences', { error: err instanceof Error ? err.message : String(err) });
      // Keys a later write already superseded (still queued, or carried by a
      // later flush) are not this flush's to resend.
      const owned = keys.filter((k) => !(k in pendingPatch) && lastFlushOfKey.get(k) === seq);
      if (isPermanentRejection(err)) {
        void revertRejectedFields(owned, seq);
        return;
      }
      // Never drop the change silently: fold the failed patch back and retry
      // with backoff. The UI already shows the new value, so a lost PATCH
      // silently reverts it on the next app load.
      const refold: Record<string, unknown> = {};
      for (const k of owned) refold[k] = (sentPatch as Record<string, unknown>)[k];
      pendingPatch = { ...(refold as Partial<UserPreferences>), ...pendingPatch };
      watchLeave();
      if (Object.keys(pendingPatch).length === 0) return;
      if (serverSyncEnabled && flushRetryCount < FLUSH_MAX_RETRIES) {
        flushRetryCount += 1;
        const delay = Math.min(30_000, 5_000 * 2 ** (flushRetryCount - 1));
        if (flushRetryTimer) clearTimeout(flushRetryTimer);
        flushRetryTimer = setTimeout(flushToServer, delay);
      } else {
        debugLogger.error('Preferences save gave up after retries — change may revert on next load');
      }
    })
    .finally(() => {
      untrackInflight(keys);
    });
}

/** The keys of flush `seq` that a competing save touched while it was on the wire (and forget them). */
function takeContested(keys: string[], seq: number): string[] {
  const contested: string[] = [];
  for (const k of keys) {
    if (contestedKeys.get(k) !== seq) continue;
    contestedKeys.delete(k);
    contested.push(k);
  }
  return contested;
}

// Last-chance flush: a change made <300ms before closing the tab/PWA used to
// evaporate (the debounce timer died with the page). `keepalive` lets the
// browser finish the PATCH after unload. Otherwise it is an ordinary flush:
// `pagehide` also fires when the page enters the back/forward cache, and a page
// restored from there must still own — and retry — a send that failed.
// `beforeunload` sends it first, while the page is still alive: a save started
// on `pagehide` in a page a service worker controls never reached the server
// (RU-13.3 v2 #39). That listener is held only while a change waits to be sent
// (watchLeave) — in some browsers any such listener keeps the page out of the
// back/forward cache.
function flushOnLeave(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  flushToServer({ keepalive: true });
}

function watchLeave(): void {
  if (typeof window === 'undefined') return;
  if (serverSyncEnabled && Object.keys(pendingPatch).length > 0) window.addEventListener('beforeunload', flushOnLeave);
  else window.removeEventListener('beforeunload', flushOnLeave);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushOnLeave);
}

// Fields whose local state became newer than an in-flight init() fetch's
// snapshot: written locally (their PATCH is already on its way to the server
// via schedulePatch) or applied from another device's broadcast (server state
// from after the snapshot). Either way the response must not revert them —
// otherwise it silently undoes a change the server already has or is about
// to store.
const initWriteTrackers = new Set<Set<keyof UserPreferences>>();

function noteFieldsNewerThanInitSnapshot(keys: string[]) {
  for (const tracker of initWriteTrackers) {
    for (const key of keys) tracker.add(key as keyof UserPreferences);
  }
}

/** Server snapshot with the fields written locally since the fetch started laid on top. */
function overlayLocalWrites(
  server: UserPreferences,
  local: UserPreferences,
  written: Set<keyof UserPreferences>
): UserPreferences {
  const merged: UserPreferences = { ...server };
  for (const key of written) {
    if (local[key] === undefined) delete merged[key];
    else (merged as Record<string, unknown>)[key] = local[key];
  }
  return merged;
}

function schedulePatch(partial: Partial<UserPreferences>) {
  noteFieldsNewerThanInitSnapshot(Object.keys(partial));
  Object.assign(pendingPatch, partial);
  // A new change gets a fresh retry budget — after an earlier give-up the
  // queued values would otherwise be sent once more with no retry ever again.
  flushRetryCount = 0;
  if (!serverSyncEnabled) return;
  watchLeave();
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(flushToServer, DEBOUNCE_MS);
}

export const usePreferencesStore = create<PreferencesStore>((set, get) => ({
  preferences: readCache(),
  overrides: [],
  loaded: false,
  onboardingNameDraft: readOnboardingNameDraft(),

  setOnboardingNameDraft: (value) => {
    const draft = { value, submitted: false };
    writeOnboardingNameDraft(draft);
    set({ onboardingNameDraft: draft });
  },

  submitOnboardingName: () => {
    const value = get().onboardingNameDraft?.value.trim();
    if (!value) {
      get().discardOnboardingName();
      return;
    }
    const draft = { value, submitted: true };
    writeOnboardingNameDraft(draft);
    set({ onboardingNameDraft: draft });
    if (serverSyncEnabled) get().updatePreferences({ displayName: value });
  },

  discardOnboardingName: () => {
    writeOnboardingNameDraft(null);
    set({ onboardingNameDraft: null });
    delete pendingPatch.displayName;
    watchLeave();
  },

  setAuthenticated: (authenticated) => {
    if (serverSyncEnabled === authenticated) return;
    serverSyncEnabled = authenticated;
    syncGeneration += 1;
    initPromise = null;
    set({ loaded: false });
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    if (flushRetryTimer) clearTimeout(flushRetryTimer);
    flushRetryTimer = null;
    flushRetryCount = 0;
    watchLeave();
  },

  init: async () => {
    if (!serverSyncEnabled) return;
    if (get().loaded) return;
    if (initPromise) return initPromise;
    const generation = syncGeneration;
    const draft = get().onboardingNameDraft;
    if (draft?.submitted) get().updatePreferences({ displayName: draft.value.trim() });
    // Unsent user intent, including a restored onboarding draft, wins over
    // the snapshot even when the edit preceded this initial GET.
    const localWrites = new Set([
      ...Object.keys(pendingPatch), ...inflightKeys.keys(),
    ] as (keyof UserPreferences)[]);
    initWriteTrackers.add(localWrites);
    const isCurrent = () => serverSyncEnabled && generation === syncGeneration;
    initPromise = (async () => {
    try {
      const serverPrefs = await preferencesApi.get();
      if (!isCurrent()) return;
      const { _overrides, ...serverOnly } = serverPrefs;
      // Server-only metadata (_overrides) is excluded from writeCache (prefs only).
      const hasServerData = Object.keys(serverOnly).length > 0;

      if (hasServerData) {
        // Server has data — it's the source of truth, except for fields written
        // locally after this fetch started (their PATCH is already scheduled).
        const prefs = overlayLocalWrites(serverOnly, get().preferences, localWrites);
        set({ preferences: prefs, overrides: _overrides ?? [], loaded: true });
        writeCache(prefs);
        // Sync i18next language with stored preference (Epic 22)
        if (prefs.language) {
          i18n.changeLanguage(prefs.language);
        }
        // Story BS-6: apply a stored client log level to the live debug logger on load.
        if (prefs.debugClientLogLevel) {
          setDebugLogLevel(prefs.debugClientLogLevel);
        }
        // Sync chat-store fields that derive from preferences (handles origin change
        // where the localStorage cache was empty when chatStore was first created).
        try {
          const { useChatStore } = await import('./chatStore');
          const chat = useChatStore.getState();
          // A conversation-pinned mode (a pick, or the join answer's remembered
          // mode on a deep-link open that beat this fetch) stays.
          if (!chat.permissionTouched) chat.resetPermissionMode('prefs-init');
          // A session-pinned effort (explicit pick / session-record restore on a
          // deep-link join that can beat this fetch) must not be stomped by the
          // boot re-sync — the reset only re-seeds the untouched default.
          if (!chat.effortTouched) chat.resetSelectedEffort();
        } catch { /* chatStore may not be initialized yet */ }
      } else {
        // Server empty — migrate from localStorage
        const legacy = collectLegacyPreferences();
        const hasLegacy = Object.keys(legacy).length > 0;
        if (hasLegacy) {
          // Send legacy data to server
          const migrated = await preferencesApi.update(legacy);
          if (!isCurrent()) return;
          const saved = overlayLocalWrites(
            migrated,
            get().preferences,
            localWrites
          );
          set({ preferences: saved, loaded: true });
          writeCache(saved);
          try {
            const { useChatStore } = await import('./chatStore');
            const chat = useChatStore.getState();
            if (!chat.permissionTouched) chat.resetPermissionMode('prefs-migrate');
            if (!chat.effortTouched) chat.resetSelectedEffort();
          } catch { /* chatStore may not be initialized yet */ }
        } else {
          // Nothing on the server: the cache (another server on this origin, a
          // replaced data folder) is not this server's settings and must not
          // stay on screen or seed new sessions as if it were.
          const prefs = overlayLocalWrites({}, get().preferences, localWrites);
          set({ preferences: prefs, overrides: _overrides ?? [], loaded: true });
          writeCache(prefs);
          try {
            const { useChatStore } = await import('./chatStore');
            const chat = useChatStore.getState();
            if (!chat.permissionTouched) chat.resetPermissionMode('prefs-init');
            if (!chat.effortTouched) chat.resetSelectedEffort();
          } catch { /* chatStore may not be initialized yet */ }
        }
      }
      // No stored language: the screen shows the detected one, but output the server sends with no
      // request to read a language from (notifications) only knows the stored value and falls back
      // to English. Store the displayed language once (RU-13.2 v2 #31). A stored value, a pick
      // still on its way, or another device's broadcast during the GET wins.
      if (isCurrent() && !get().preferences.language
        && !localWrites.has('language') && !hasLocalWriteInFlight('language')) {
        const updated = { ...get().preferences, language: displayedLanguage() };
        set({ preferences: updated });
        writeCache(updated);
        schedulePatch({ language: updated.language });
      }
    } catch (err) {
      if (!isCurrent()) return;
      debugLogger.error('Failed to init preferences', { error: err instanceof Error ? err.message : String(err) });
      // Settle with the cache so provider/default seeding can proceed. A new
      // authentication session resets loaded and fetches the server again.
      set({ loaded: true });
    } finally {
      initWriteTrackers.delete(localWrites);
      if (isCurrent()) {
        initPromise = null;
        flushToServer();
      }
    }
    })();
    return initPromise;
  },

  refresh: async () => {
    // Before the first answer, init() is the read (and owns the migration and session re-seed).
    if (!serverSyncEnabled || !get().loaded || initPromise) return;
    const generation = syncGeneration;
    const seq = ++refreshSeq;
    // Same rule as init(): fields written here, or by another device's broadcast, after the read
    // left are newer than its answer and keep their value.
    const newer = new Set([...Object.keys(pendingPatch), ...inflightKeys.keys()] as (keyof UserPreferences)[]);
    initWriteTrackers.add(newer);
    try {
      const { _overrides, ...server } = await preferencesApi.get();
      if (!serverSyncEnabled || generation !== syncGeneration || seq !== refreshSeq) return;
      applyServerPreferences(stripUnbroadcast(server), newer);
      set({ overrides: _overrides ?? [] });
    } catch (err) {
      debugLogger.error('Failed to re-read preferences after reconnect', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      initWriteTrackers.delete(newer);
    }
  },

  updatePreference: (key, value) => {
    const updated = { ...get().preferences, [key]: value };
    set({ preferences: updated });
    writeCache(updated);
    // Story BS-6: apply a client log level change immediately on the origin device.
    if (key === 'debugClientLogLevel' && typeof value === 'string') {
      setDebugLogLevel(value);
    }
    schedulePatch({ [key]: value } as Partial<UserPreferences>);
  },

  updatePreferences: (partial) => {
    const updated = { ...get().preferences, ...partial };
    set({ preferences: updated });
    writeCache(updated);
    schedulePatch(partial);
  },

  setLanguage: (lang: SupportedLanguage) => {
    const switched = i18n.changeLanguage(lang);
    const updated = { ...get().preferences, language: lang };
    set({ preferences: updated });
    writeCache(updated);
    schedulePatch({ language: lang });
    return switched.then(() => undefined);
  },
}));

// ── Multi-device sync ──────────────────────────────────────────────────────
// Preference changes made on OTHER browsers arrive via the `preferences:changed`
// socket event (the server excludes this browser from its own echo). Apply them
// so an open settings screen on this device reflects the change live, instead of
// only after a manual reload.
let prefSyncRegistered = false;
let prefSyncRetry = 0;
const PREF_SYNC_MAX_RETRIES = 30;

/**
 * What the server leaves out of `preferences:changed`: credential-bearing fields (dedicated masked
 * endpoints) and device-local ones (diff layout; the theme bundle unless theme sync is on). A full
 * read carries them, but another device's value must not replace this device's — so a reconnect
 * re-read drops them exactly as a broadcast would.
 */
function stripUnbroadcast(server: UserPreferences): UserPreferences {
  const safe: UserPreferences = { ...server };
  delete safe.telegram;
  delete safe.webPush;
  delete safe.diffLayout;
  if (server.themeSyncEnabled !== true) {
    delete safe.theme;
    delete safe.themePresetLight;
    delete safe.themePresetDark;
  }
  return safe;
}

/**
 * Take the server's settings — a broadcast, or a reconnect re-read stripped like one — as this
 * device's, except where a local write is newer: still queued, on the wire, or (for a re-read)
 * made after the read left (`newerLocal`).
 */
function applyServerPreferences(server: UserPreferences, newerLocal?: Set<keyof UserPreferences>): void {
  const current = usePreferencesStore.getState().preferences;
  // Start from the SERVER object so deletions propagate: the old
  // `{...current, ...data}` shallow merge could never REMOVE a key, so a
  // field cleared on another device (restore-default system prompt,
  // "SDK default" effort) stayed alive here — and re-saving from this
  // device resurrected it on the server.
  const merged: UserPreferences = { ...server };
  // Re-add what the broadcast intentionally strips (credential-bearing /
  // device-local fields) — absence there is NOT a deletion.
  const stripped: (keyof UserPreferences)[] = ['telegram', 'webPush', 'diffLayout'];
  const themeBundle: (keyof UserPreferences)[] = ['theme', 'themePresetLight', 'themePresetDark'];
  for (const key of [...stripped, ...themeBundle]) {
    if (!(key in server) && current[key] !== undefined) {
      (merged as Record<string, unknown>)[key] = current[key];
    }
  }
  // Local writes still pending or on the wire WIN over the server's value:
  // the server has not seen ours yet, and (since we are excluded from our
  // own echo) no later event would ever correct the revert.
  for (const key of Object.keys({ ...current, ...server })) {
    if (!hasLocalWriteInFlight(key) && !newerLocal?.has(key as keyof UserPreferences)) continue;
    const localValue = current[key as keyof UserPreferences];
    // Ours is on the wire and the server says otherwise: which save it keeps depends on which
    // reached it last, and the broadcast cannot tell (the server announces a save before it
    // answers it) — settle it when that flush answers (SR-D v2 #11). A key still queued goes
    // out after this, so ours is the later save there.
    if (inflightKeys.has(key) && !(key in pendingPatch)
      && JSON.stringify((server as Record<string, unknown>)[key]) !== JSON.stringify(localValue)) {
      const seq = lastFlushOfKey.get(key);
      if (seq !== undefined) contestedKeys.set(key, seq);
    }
    if (localValue === undefined) delete (merged as Record<string, unknown>)[key];
    else (merged as Record<string, unknown>)[key] = localValue;
  }
  usePreferencesStore.setState({ preferences: merged });
  writeCache(merged);
  // Follow a language change made on another device.
  if (merged.language && merged.language !== i18n.language) {
    i18n.changeLanguage(merged.language);
  }
  // Follow a client log level change made on another device — the store
  // and the select already show it; the live logger must match.
  if (merged.debugClientLogLevel && merged.debugClientLogLevel !== current.debugClientLogLevel) {
    setDebugLogLevel(merged.debugClientLogLevel);
  }
}

function registerPreferencesSync(): void {
  if (prefSyncRegistered) return;
  try {
    const socket = getSocket();
    socket.on('preferences:changed', (data: { preferences: UserPreferences }) => {
      const current = usePreferencesStore.getState().preferences;
      applyServerPreferences(data.preferences);
      const merged = usePreferencesStore.getState().preferences;
      // A broadcast landing while init()'s GET is still in flight is newer than
      // that fetch's snapshot — keep its fields out of the response's reach,
      // including the ones it deleted (absent from the broadcast, gone here).
      noteFieldsNewerThanInitSnapshot(
        Object.keys({ ...current, ...data.preferences }).filter((k) => k in data.preferences || !(k in merged)),
      );
    });
    // A reconnect is a new connection: every broadcast sent while this browser was away is lost
    // for good (SR-D v2 #7). App resume lands here too — it reconnects a socket it suspects dead.
    socket.on('connect', () => {
      void usePreferencesStore.getState().refresh();
    });
    prefSyncRegistered = true;
  } catch {
    if (++prefSyncRetry < PREF_SYNC_MAX_RETRIES) {
      setTimeout(registerPreferencesSync, 100);
    }
  }
}

setTimeout(registerPreferencesSync, 0);
