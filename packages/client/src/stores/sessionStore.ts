/**
 * Session Store - Zustand store for session list state
 * [Source: Story 3.4 - Task 2]
 */

import { create } from 'zustand';
import type { SessionListItem, SessionContentScan, SessionListResponse } from '@hammoc/shared';
import { sessionsApi } from '../services/api/sessions';
import { ApiError, type ReadSource, type SourcedRead } from '../services/api/client';
import { getSocket } from '../services/socket';
import i18n from '../i18n';

export type ErrorType = 'none' | 'not_found' | 'network' | 'server' | 'unknown';

/**
 * RU-09.2.1 v2 #17: what a delete did — the counts when the server answered, its reason
 * when it refused. A delete's outcome is the caller's to report; the list's own `error`
 * (a failed read, drawn as the list's error screen) is not the place for it.
 */
export interface SessionDeleteOutcome {
  deleted: number;
  /** Left as they were: running, or held by a script run */
  skipped: number;
  failed: number;
  error?: string;
  /**
   * RU-09.1.2 v2 #46: the server refused because the conversation waits for an answer —
   * the list had not heard so yet; the caller asks "stop and delete?" instead of the error.
   */
  awaitingAnswer?: boolean;
}

/** Options of a delete — `stopAwaiting`: the person confirmed stopping a conversation waiting for an answer. */
export interface SessionDeleteOptions {
  stopAwaiting?: boolean;
}

const deleteRefusal = (err: unknown): string =>
  err instanceof ApiError ? err.message : i18n.t('notification:session.deleteError');

/**
 * RU-09.1.2 v2 #46: why a list row's delete is not offered — its turn is generating, or a
 * script run holds its running turn. A turn waiting for a person's answer (and no run
 * holding it) is offered: its delete asks "stop and delete?". The server judges again.
 */
export function sessionDeleteBlock(session: SessionListItem): 'generating' | 'runnerHeld' | undefined {
  if (!session.isStreaming) return undefined;
  if (session.runnerOwner) return 'runnerHeld';
  return session.isAwaitingAnswer ? undefined : 'generating';
}

const refusedOutcome = (err: unknown): SessionDeleteOutcome => ({
  deleted: 0,
  skipped: 0,
  failed: 0,
  error: deleteRefusal(err),
  ...(err instanceof ApiError && err.code === 'SESSION_AWAITING_ANSWER' ? { awaitingAnswer: true } : {}),
});

/**
 * Step size for widening the content-search scan window. Each "search more"
 * click raises the server-side cap by this many sessions. Must match the
 * server default (DEFAULT_CONTENT_SCAN_LIMIT).
 */
const CONTENT_SCAN_STEP = 100;

/**
 * Rows of the list that belong to the server's paginated result. No-JSONL placeholder
 * sessions are prepended by the server but are not part of it; JSONL-backed sessions
 * with isWaiting ARE in it and count.
 */
function pagedRowCount(sessions: SessionListItem[]): number {
  return sessions.filter(s => !(s.isWaiting && !s.firstPrompt && s.messageCount === 0)).length;
}

type RunnerOwner = NonNullable<SessionListItem['runnerOwner']>;

/**
 * BS-34: apply a live ownership change to a row. An acquisition also makes the
 * session a member of the acquiring tree's group (it joins the group card at
 * once); a release clears only the hold — the membership after it is the
 * server's to judge (a recorded trace keeps a tree's group, no trace leaves none),
 * so the listener re-reads the list instead of guessing (RU-03.1 v2 verify19 신규-B).
 */
function withRunnerOwner(session: SessionListItem, owner: RunnerOwner | null): SessionListItem {
  if (!owner) return { ...session, runnerOwner: undefined };
  const group = { kind: 'runner' as const, id: owner.instanceId, label: owner.displayName ?? owner.instanceId };
  return {
    ...session,
    runnerOwner: owner,
    groups: [group, ...(session.groups ?? []).filter((g) => g.kind !== 'runner')],
  };
}

interface SessionState {
  sessions: SessionListItem[];
  currentProjectSlug: string | null;
  isLoading: boolean;
  isRefreshing: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  total: number;
  error: string | null;
  errorType: ErrorType;
  includeEmpty: boolean;
  searchQuery: string;
  searchContent: boolean;
  isSearching: boolean;
  /** Current content-search scan cap (sessions). Raised in CONTENT_SCAN_STEP steps by searchMoreContent. */
  contentScanLimit: number;
  /** Latest content-search scan progress from the server, or null when not content-searching. */
  contentScan: SessionContentScan | null;
  /** True while a "search more" (widen scan window) request is in flight. */
  isSearchingMore: boolean;
  /** @internal monotonic counter to discard stale search responses */
  _searchVersion: number;
  /** @internal monotonic counter to discard stale fetchSessions responses */
  _fetchVersion: number;
  /** @internal timestamp of last successful fetch */
  _lastFetchedAt: number;
  /**
   * Story 66.4 (AC 1, 5): where the project's list shown came from and the moment it describes —
   * a server answer, or a stored copy (drawn while nothing else could be). Null until a read of
   * this project drew one. With `isLoading` / `isRefreshing` (reading) and `error` (the last read
   * failed) it is the list's state the toolbar draws.
   */
  listSource: ReadSource | null;
  /**
   * @internal the limit the last list read asked for (undefined = the whole list). A
   * reconnect re-reads the same window — the overview reads everything, the paged
   * screens their first page plus what "load more" appended (RU-03.1 v2 verify15 신규-A).
   */
  _listLimit: number | undefined;
  /**
   * The viewed conversation's runner owner as its session:join answer reported it (owner
   * null = unowned), kept current by that session's ownership changes. Null until the join
   * answers, and cleared when the screen moves to another conversation. The session list
   * holds only its newest window, so a runner conversation pushed out of it read as unowned
   * (RU-03.2.1 v2 verify23 #29).
   */
  viewedRunnerOwner: { sessionId: string; owner: { instanceId: string; displayName?: string } | null } | null;
}

interface SessionActions {
  fetchSessions: (projectSlug: string, options?: { limit?: number; skipIfFresh?: boolean }) => Promise<void>;
  /** Load more sessions (append to existing list) */
  loadMoreSessions: (projectSlug: string, options?: { limit?: number }) => Promise<void>;
  clearSessions: () => void;
  clearError: () => void;
  /** Update a session's streaming status (called from socket listener) */
  updateSessionStreaming: (sessionId: string, active: boolean) => void;
  /** Update a session's waiting status (called from socket listener) */
  updateSessionWaiting: (sessionId: string, waiting: boolean) => void;
  /** Update a session's pending question status (called from socket listener) */
  updateSessionPendingQuestion: (sessionId: string, hasPendingQuestion: boolean) => void;
  /** Update a session's awaiting-answer mark (called from socket listener — RU-09.1.2 v2 #46) */
  updateSessionAwaitingAnswer: (sessionId: string, awaitingAnswer: boolean) => void;
  /** Update a session's unread mark (called from socket listener) */
  updateSessionUnread: (sessionId: string, unread: boolean) => void;
  /** Update a session's runner-owner (called from socket listener; null = released) */
  updateSessionRunnerOwner: (sessionId: string, owner: { instanceId: string; displayName?: string } | null) => void;
  /** Set (or clear, with null) the viewed conversation's runner owner — see viewedRunnerOwner */
  setViewedRunnerOwner: (entry: SessionState['viewedRunnerOwner']) => void;
  /** Clear every unread mark in the project at once */
  markAllSessionsRead: (projectSlug: string) => Promise<boolean>;
  /** Delete a single session */
  deleteSession: (projectSlug: string, sessionId: string, options?: SessionDeleteOptions) => Promise<SessionDeleteOutcome>;
  /** Delete multiple sessions at once */
  deleteSessions: (projectSlug: string, sessionIds: string[], options?: SessionDeleteOptions) => Promise<SessionDeleteOutcome>;
  /** Toggle include empty sessions */
  setIncludeEmpty: (includeEmpty: boolean) => void;
  /** Rename a session (optimistic update + API call) */
  renameSession: (projectSlug: string, sessionId: string, name: string | null) => Promise<boolean>;
  /** Pin/unpin a session (optimistic update + local re-sort + API call) */
  setSessionPinned: (projectSlug: string, sessionId: string, pinned: boolean) => Promise<boolean>;
  /** Search sessions by query */
  searchSessions: (projectSlug: string, query: string, searchContent: boolean) => Promise<void>;
  /** Widen the content-search scan window by one step and re-run the content search */
  searchMoreContent: (projectSlug: string) => Promise<void>;
  /** Clear search state and re-fetch normal list */
  clearSearch: (projectSlug: string) => Promise<void>;
  /** Reset search state without re-fetching (for unmount cleanup) */
  resetSearchState: () => void;
  /** Update search content toggle state */
  setSearchContent: (searchContent: boolean) => void;
}

type SessionStore = SessionState & SessionActions;

export const useSessionStore = create<SessionStore>((set, get) => ({
  // State
  sessions: [],
  currentProjectSlug: null,
  isLoading: false,
  isRefreshing: false,
  isLoadingMore: false,
  hasMore: false,
  total: 0,
  error: null,
  errorType: 'none',
  includeEmpty: false,
  searchQuery: '',
  searchContent: false,
  isSearching: false,
  contentScanLimit: CONTENT_SCAN_STEP,
  contentScan: null,
  isSearchingMore: false,
  _searchVersion: 0,
  _fetchVersion: 0,
  viewedRunnerOwner: null,
  _lastFetchedAt: 0,
  listSource: null,
  _listLimit: undefined,

  // Actions
  fetchSessions: async (projectSlug: string, options?: { limit?: number; skipIfFresh?: boolean }) => {
    const state = get();

    // Skip fetch if data is fresh enough (same project, no error, fetched within 2 seconds)
    const FRESH_THRESHOLD_MS = 2000;
    if (
      options?.skipIfFresh &&
      state.currentProjectSlug === projectSlug &&
      state.sessions.length > 0 &&
      !state.error &&
      Date.now() - state._lastFetchedAt < FRESH_THRESHOLD_MS
    ) {
      return;
    }

    // Clear sessions and search state if switching projects
    if (state.currentProjectSlug !== projectSlug) {
      set({
        sessions: [],
        listSource: null,
        currentProjectSlug: projectSlug,
        isSearching: false,
        searchQuery: '',
        searchContent: false,
        contentScanLimit: CONTENT_SCAN_STEP,
        contentScan: null,
        isSearchingMore: false,
        _searchVersion: state._searchVersion + 1,
      });
    }

    // Bump fetch version to discard any in-flight responses from previous calls
    const fetchVersion = get()._fetchVersion + 1;
    // A search (or clearing one) started after this fetch makes its response stale:
    // the fetch was built from the search state of its start.
    const searchVersion = get()._searchVersion;

    // Only show loading skeleton when there are no cached sessions.
    // Otherwise keep stale data visible while revalidating.
    const hasCachedData = get().sessions.length > 0;
    set({
      isLoading: !hasCachedData,
      isRefreshing: hasCachedData,
      error: null,
      errorType: 'none',
      _fetchVersion: fetchVersion,
      _listLimit: options?.limit,
    });
    const fetchStartedAt = Date.now();
    const current = () => get()._fetchVersion === fetchVersion && get()._searchVersion === searchVersion && get().currentProjectSlug === projectSlug;
    // Story 66.4 (AC 1, 5): nothing drawn for this project yet — after a wait the stored copy is
    // drawn while this read goes on. Never over a list a real answer drew (a copy is not newer
    // than it), and not for a search (its result list is drawn as before).
    const heard: { source?: ReadSource } = {};
    const drawCopy = (copy: SessionListResponse, source: ReadSource) => {
      if (!current() || get().listSource?.origin === 'server') return;
      set({ sessions: withRecentChanges(copy.sessions, fetchStartedAt), hasMore: copy.hasMore, total: copy.total, contentScan: copy.contentScan ?? null, listSource: source, isLoading: false, isRefreshing: true });
    };
    try {
      const { includeEmpty, searchQuery, searchContent, contentScanLimit } = get();
      const apiOptions: { includeEmpty?: boolean; limit?: number; query?: string; searchContent?: boolean; contentScanLimit?: number; read: SourcedRead<SessionListResponse> } = {
        includeEmpty,
        limit: options?.limit,
        read: {
          onSource: (source) => { heard.source = source; },
          ...(!hasCachedData && get().listSource === null && !searchQuery ? { onCopy: drawCopy } : {}),
        },
      };
      if (searchQuery) {
        apiOptions.query = searchQuery;
        apiOptions.searchContent = searchContent;
        if (searchContent) {
          // A content-search re-run (e.g. socket-triggered refresh) must reproduce the
          // same scan window so the visible result set stays stable.
          apiOptions.limit = contentScanLimit;
          apiOptions.contentScanLimit = contentScanLimit;
        }
      }
      const response = await sessionsApi.list(projectSlug, apiOptions);
      // Discard stale response if a newer fetch or search was issued or project changed
      if (!current()) {
        if (get()._fetchVersion === fetchVersion) set({ isLoading: false, isRefreshing: false });
        return;
      }
      const source: ReadSource = heard.source ?? { origin: 'server', asOf: Date.now() };
      if (source.origin === 'copy') {
        // The service worker answered with its copy — the server was out of reach: the read
        // failed. The copy is drawn only where no real answer drew the list.
        const failed = { error: i18n.t('notification:session.networkError'), errorType: 'network' as const, isLoading: false, isRefreshing: false };
        if (get().listSource?.origin === 'server') set(failed);
        else set({ ...failed, sessions: withRecentChanges(response.sessions, fetchStartedAt), hasMore: response.hasMore, total: response.total, contentScan: response.contentScan ?? null, listSource: source });
        return;
      }
      const sessions = withRecentChanges(response.sessions, fetchStartedAt);
      set({ sessions, hasMore: response.hasMore, total: response.total, contentScan: response.contentScan ?? null, listSource: source, isLoading: false, isRefreshing: false, _lastFetchedAt: source.asOf });
    } catch (err) {
      // Discard stale error if a newer fetch or search was issued or project changed
      if (!current()) {
        if (get()._fetchVersion === fetchVersion) set({ isLoading: false, isRefreshing: false });
        return;
      }
      const setError = (error: string, errorType: ErrorType) =>
        set({ error, errorType, isLoading: false, isRefreshing: false });

      if (err instanceof ApiError) {
        if (err.status === 404) {
          setError(i18n.t('notification:session.notFound'), 'not_found');
        } else if (err.status >= 500) {
          setError(i18n.t('notification:session.serverError'), 'server');
        } else {
          setError(err.message, 'unknown');
        }
      } else if (err instanceof TypeError && err.message.includes('fetch')) {
        setError(i18n.t('notification:session.networkError'), 'network');
      } else {
        setError(i18n.t('notification:session.loadError'), 'unknown');
      }
    }
  },

  loadMoreSessions: async (projectSlug: string, options?: { limit?: number }) => {
    const state = get();
    if (state.isLoadingMore || !state.hasMore) return;

    set({ isLoadingMore: true });
    try {
      const { includeEmpty, searchQuery, searchContent } = get();
      const limit = options?.limit ?? 20;
      // Capture offset from current state right before the API call.
      const offset = pagedRowCount(get().sessions);
      const apiOptions: { includeEmpty?: boolean; limit?: number; offset?: number; query?: string; searchContent?: boolean; contentScanLimit?: number } = {
        includeEmpty,
        limit,
        offset,
      };
      if (searchQuery) {
        apiOptions.query = searchQuery;
        apiOptions.searchContent = searchContent;
        if (searchContent) apiOptions.contentScanLimit = get().contentScanLimit;
      }
      const response = await sessionsApi.list(projectSlug, apiOptions);
      // Use functional set to avoid stale state after await.
      // Discard response if context changed (project switch or query change).
      set((prev) => {
        if (prev.currentProjectSlug !== projectSlug || prev.searchQuery !== searchQuery) {
          return { isLoadingMore: false };
        }
        const existingIds = new Set(prev.sessions.map(s => s.sessionId));
        const newSessions = response.sessions.filter(s => !existingIds.has(s.sessionId));
        return {
          sessions: [...prev.sessions, ...newSessions],
          hasMore: response.hasMore,
          isLoadingMore: false,
        };
      });
    } catch {
      set({ isLoadingMore: false });
    }
  },

  clearSessions: () =>
    set((prev) => ({
      sessions: [],
      listSource: null,
      currentProjectSlug: null,
      hasMore: false,
      error: null,
      errorType: 'none',
      _lastFetchedAt: 0,
      _fetchVersion: prev._fetchVersion + 1,
    })),

  clearError: () => set({ error: null, errorType: 'none' }),

  updateSessionStreaming: (sessionId: string, active: boolean) => {
    const { sessions } = get();
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return;
    // Turn start and turn end are both "last activity" — refresh the card timestamp
    // at both boundaries so the displayed time and sort position update immediately.
    const session = {
      ...sessions[idx],
      isStreaming: active || undefined,
      modified: new Date().toISOString(),
      ...(!active && { hasPendingQuestion: undefined, isAwaitingAnswer: undefined }),
    };
    if (active && idx > 0) {
      const updated = [
        session,
        ...sessions.slice(0, idx),
        ...sessions.slice(idx + 1),
      ];
      set({ sessions: updated });
    } else {
      const updated = [...sessions];
      updated[idx] = session;
      set({ sessions: updated });
    }
  },

  updateSessionWaiting: (sessionId: string, waiting: boolean) => {
    const { sessions } = get();
    if (waiting) {
      // Add waiting session to top of list if not already present
      if (sessions.some((s) => s.sessionId === sessionId)) {
        const updated = sessions.map((s) =>
          s.sessionId === sessionId ? { ...s, isWaiting: true } : s,
        );
        set({ sessions: updated });
      } else {
        const now = new Date().toISOString();
        // The signal says only that someone opened the conversation — not its engine. The
        // row is marked undecided (no engine badge), and its first turn's start re-reads
        // the list for the server's row (RU-03.1 v2 verify19 신규-A).
        set({
          sessions: [
            { sessionId, firstPrompt: '', messageCount: 0, created: now, modified: now, isWaiting: true, providerUnknown: true },
            ...sessions,
          ],
        });
      }
    } else {
      // Remove isWaiting flag; remove entirely if it was a JSONL-less placeholder
      const updated = sessions
        .map((s) => {
          if (s.sessionId !== sessionId) return s;
          if (s.messageCount === 0 && !s.firstPrompt) return null; // placeholder — remove
          const { isWaiting: _isWaiting, ...rest } = s;
          return rest;
        })
        .filter(Boolean) as typeof sessions;
      set({ sessions: updated });
    }
  },

  updateSessionPendingQuestion: (sessionId: string, hasPendingQuestion: boolean) => {
    const { sessions } = get();
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return;
    const updated = [...sessions];
    updated[idx] = { ...updated[idx], hasPendingQuestion: hasPendingQuestion || undefined };
    set({ sessions: updated });
  },

  updateSessionAwaitingAnswer: (sessionId: string, awaitingAnswer: boolean) => {
    const { sessions } = get();
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return;
    const updated = [...sessions];
    updated[idx] = { ...updated[idx], isAwaitingAnswer: awaitingAnswer || undefined };
    set({ sessions: updated });
  },

  updateSessionUnread: (sessionId: string, unread: boolean) => {
    const { sessions } = get();
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return;
    const updated = [...sessions];
    updated[idx] = { ...updated[idx], unread: unread || undefined };
    set({ sessions: updated });
  },

  updateSessionRunnerOwner: (sessionId: string, owner: { instanceId: string; displayName?: string } | null) => {
    const { sessions } = get();
    const idx = sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return;
    const updated = [...sessions];
    updated[idx] = withRunnerOwner(updated[idx], owner);
    set({ sessions: updated });
  },

  setViewedRunnerOwner: (entry) => set({ viewedRunnerOwner: entry }),

  deleteSession: async (projectSlug: string, sessionId: string, options?: SessionDeleteOptions) => {
    try {
      await sessionsApi.delete(projectSlug, sessionId, options);
      // Remove from local state immediately
      set((state) => ({
        sessions: state.sessions.filter((s) => s.sessionId !== sessionId),
      }));
      return { deleted: 1, skipped: 0, failed: 0 };
    } catch (err) {
      return refusedOutcome(err);
    }
  },

  setIncludeEmpty: (includeEmpty: boolean) => set({ includeEmpty }),

  searchSessions: async (projectSlug: string, query: string, searchContent: boolean) => {
    const version = get()._searchVersion + 1;
    // A new search resets the content-scan window back to its first step.
    const scanLimit = CONTENT_SCAN_STEP;
    // Search results take the list's place, so the plain list is no longer "fresh":
    // a quick reopen after clearing the search must fetch it again (RU-09.2.1 v2 #12).
    set({ isSearching: true, searchQuery: query, searchContent, error: null, errorType: 'none', _searchVersion: version, contentScanLimit: scanLimit, contentScan: null, isSearchingMore: false, _lastFetchedAt: 0 });
    try {
      const { includeEmpty } = get();
      const response = await sessionsApi.list(projectSlug, {
        query,
        searchContent,
        includeEmpty,
        // Content search shows every match within the scanned window (limit tracks the
        // scan cap); metadata search keeps its 20-per-page pagination.
        limit: searchContent ? scanLimit : 20,
        offset: 0,
        ...(searchContent && { contentScanLimit: scanLimit }),
      });
      // Discard stale response if a newer search or clearSearch was issued, or project changed
      if (get()._searchVersion !== version || get().currentProjectSlug !== projectSlug) return;
      set({
        sessions: response.sessions,
        hasMore: response.hasMore,
        total: response.total,
        contentScan: response.contentScan ?? null,
        isSearching: false,
      });
    } catch (err) {
      if (get()._searchVersion !== version || get().currentProjectSlug !== projectSlug) return;
      const message = err instanceof ApiError ? err.message : i18n.t('chat:session.searchError');
      set({ error: message, errorType: 'unknown', isSearching: false });
    }
  },

  searchMoreContent: async (projectSlug: string) => {
    const state = get();
    // Only meaningful for an active content search that still has unscanned sessions.
    if (
      state.isSearchingMore ||
      !state.searchQuery ||
      !state.searchContent ||
      !state.contentScan ||
      state.contentScan.scanned >= state.contentScan.scannable
    ) {
      return;
    }
    // Ride the current search generation — a new searchSessions/clearSearch bumps
    // _searchVersion and invalidates this widen request.
    const version = state._searchVersion;
    const query = state.searchQuery;
    const nextScanLimit = state.contentScanLimit + CONTENT_SCAN_STEP;
    set({ isSearchingMore: true, contentScanLimit: nextScanLimit });
    try {
      const { includeEmpty } = get();
      const response = await sessionsApi.list(projectSlug, {
        query,
        searchContent: true,
        includeEmpty,
        limit: nextScanLimit,
        offset: 0,
        contentScanLimit: nextScanLimit,
      });
      // Discard if a newer search/clear was issued, or project/query changed.
      if (
        get()._searchVersion !== version ||
        get().currentProjectSlug !== projectSlug ||
        get().searchQuery !== query
      ) {
        set({ isSearchingMore: false });
        return;
      }
      set({
        sessions: response.sessions,
        hasMore: response.hasMore,
        total: response.total,
        contentScan: response.contentScan ?? null,
        isSearchingMore: false,
      });
    } catch {
      set({ isSearchingMore: false });
    }
  },

  clearSearch: async (projectSlug: string) => {
    // Bump version to invalidate any in-flight searchSessions / searchMoreContent
    const version = get()._searchVersion + 1;
    set({ searchQuery: '', searchContent: false, isSearching: false, isSearchingMore: false, contentScanLimit: CONTENT_SCAN_STEP, contentScan: null, _searchVersion: version });
    await get().fetchSessions(projectSlug, { limit: 20 });
  },

  resetSearchState: () => {
    const version = get()._searchVersion + 1;
    set({ searchQuery: '', searchContent: false, isSearching: false, isSearchingMore: false, contentScanLimit: CONTENT_SCAN_STEP, contentScan: null, _searchVersion: version });
  },

  setSearchContent: (searchContent: boolean) => set({ searchContent }),

  setSessionPinned: async (projectSlug: string, sessionId: string, pinned: boolean) => {
    const prev = get().sessions.find((s) => s.sessionId === sessionId)?.pinned;
    // Optimistic update + local re-sort mirroring the server's default-list rule
    // (pinned > streaming > modified desc; stable sort keeps ties in place).
    // During an active search the server does not pin-rank, so only flag there.
    const applyPin = (state: SessionState, value: boolean | undefined) => {
      const flagged = state.sessions.map((s) =>
        s.sessionId === sessionId ? { ...s, pinned: value || undefined } : s,
      );
      if (state.searchQuery) return { sessions: flagged };
      const modifiedMs = (s: SessionListItem) => {
        const ms = new Date(s.modified).getTime();
        return Number.isNaN(ms) ? 0 : ms;
      };
      return {
        sessions: [...flagged].sort((a, b) =>
          (Number(!!b.pinned) - Number(!!a.pinned)) ||
          (Number(!!b.isStreaming) - Number(!!a.isStreaming)) ||
          (modifiedMs(b) - modifiedMs(a)),
        ),
      };
    };
    set((state) => applyPin(state, pinned));
    try {
      await sessionsApi.updatePin(projectSlug, sessionId, pinned);
      return true;
    } catch {
      // Revert on failure
      set((state) => applyPin(state, prev));
      return false;
    }
  },

  markAllSessionsRead: async (projectSlug: string) => {
    const prev = get().sessions;
    // No "nothing unread here" shortcut: the request covers the whole project, and the
    // loaded rows may be just one page or a search — the page decides when it is moot.
    const cleared = new Set(prev.filter((s) => s.unread).map((s) => s.sessionId));
    // Optimistic clear — the server broadcasts the same per-session state back.
    set({ sessions: prev.map((s) => (s.unread ? { ...s, unread: undefined } : s)) });
    try {
      await sessionsApi.markAllRead(projectSlug);
      return true;
    } catch {
      // Revert only the marks this call cleared, row by row (like pin/rename): the
      // list may have moved on meanwhile — another project, added or changed rows.
      set((state) => ({
        sessions: state.sessions.map((s) => (cleared.has(s.sessionId) && !s.unread ? { ...s, unread: true } : s)),
      }));
      return false;
    }
  },

  renameSession: async (projectSlug: string, sessionId: string, name: string | null) => {
    // Save previous name for revert
    const prev = get().sessions.find((s) => s.sessionId === sessionId)?.name;
    // Optimistic update
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.sessionId === sessionId ? { ...s, name: name || undefined } : s,
      ),
    }));
    try {
      await sessionsApi.updateName(projectSlug, sessionId, name);
      return true;
    } catch {
      // Revert on failure
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.sessionId === sessionId ? { ...s, name: prev } : s,
        ),
      }));
      return false;
    }
  },

  deleteSessions: async (projectSlug: string, sessionIds: string[], options?: SessionDeleteOptions) => {
    try {
      const res = await sessionsApi.deleteBatch(projectSlug, sessionIds, options);
      const skipped = new Set(res.skipped ?? []);
      if (res.failed === 0) {
        // Every requested session went, but the ones the server left as they were.
        const gone = new Set(sessionIds.filter((id) => !skipped.has(id)));
        set((state) => ({
          sessions: state.sessions.filter((s) => !gone.has(s.sessionId)),
        }));
      } else if (res.deleted > 0) {
        // The answer counts the failures without naming them — which rows went is the
        // server's list to say.
        scheduleListRefresh(projectSlug);
      }
      return { deleted: res.deleted, skipped: skipped.size, failed: res.failed };
    } catch (err) {
      return refusedOutcome(err);
    }
  },
}));

// --- Real-time session streaming status via WebSocket ---
// Module-level listener: subscribes once when this module is first imported.
// Uses lazy initialization to avoid issues with socket not being ready at import time.
let listenerRegistered = false;
let listenerRetryCount = 0;
const MAX_LISTENER_RETRIES = 20;
const listRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Track sessions whose streaming state was recently updated via socket event.
// Stores the timestamp of the most recent socket-based streaming state change
// so fetchSessions can detect and discard stale API values.
const recentStreamChanges = new Map<string, { active: boolean; at: number }>();
// Story 53.3 (Task 4.6): same fresh-socket-beats-stale-fetch ledger for runner
// ownership — an in-flight list fetch must not overwrite a newer
// ownership-change (the release window would leave a false lock UI).
const recentOwnerChanges = new Map<string, { owner: { instanceId: string; displayName?: string } | null; at: number }>();
// SR-D v2 #19: same ledger for the unread mark — a fetch in flight when another screen
// opened (or a turn end marked) a session must not put its stale dot back.
const recentUnreadChanges = new Map<string, { unread: boolean; at: number }>();

/**
 * A list answer with the socket changes that arrived while it was read re-applied — a socket
 * event after the read started is authoritative over the answer's row. Reconcile first, then
 * prune, so entries valid for this read are not deleted prematurely.
 */
function withRecentChanges(listed: SessionListItem[], fetchStartedAt: number): SessionListItem[] {
  const sessions = recentStreamChanges.size > 0 || recentOwnerChanges.size > 0 || recentUnreadChanges.size > 0
    ? listed.map(s => {
      let next = s;
      const change = recentStreamChanges.get(s.sessionId);
      if (change && change.at >= fetchStartedAt && (!!s.isStreaming) !== change.active) {
        next = { ...next, isStreaming: change.active || undefined };
      }
      // Story 53.3: a newer socket ownership-change beats this fetch's row.
      const ownerChange = recentOwnerChanges.get(s.sessionId);
      if (ownerChange && ownerChange.at >= fetchStartedAt) {
        next = withRunnerOwner(next, ownerChange.owner);
      }
      // SR-D v2 #19: a newer socket unread change beats this fetch's row.
      const unreadChange = recentUnreadChanges.get(s.sessionId);
      if (unreadChange && unreadChange.at >= fetchStartedAt && (!!s.unread) !== unreadChange.unread) {
        next = { ...next, unread: unreadChange.unread || undefined };
      }
      return next;
    })
    : listed;
  // Prune all stale entries from the socket-change ledgers after reconciliation
  const now = Date.now();
  for (const [id, entry] of recentStreamChanges) {
    if (now - entry.at > 10_000) recentStreamChanges.delete(id);
  }
  for (const [id, entry] of recentOwnerChanges) {
    if (now - entry.at > 10_000) recentOwnerChanges.delete(id);
  }
  for (const [id, entry] of recentUnreadChanges) {
    if (now - entry.at > 10_000) recentUnreadChanges.delete(id);
  }
  return sessions;
}

// Debounce-refresh the session list per project so concurrent multi-project
// streams each get their own refresh and rapid start/end bursts coalesce.
// A refresh is for the list on screen: fetchSessions(slug) ADOPTS slug as the
// current project, so a project the screen is not showing (left during the
// debounce, or another project room's signal) must not be fetched.
function scheduleListRefresh(slug: string) {
  const prev = listRefreshTimers.get(slug);
  if (prev) clearTimeout(prev);
  listRefreshTimers.set(slug, setTimeout(() => {
    listRefreshTimers.delete(slug);
    if (useSessionStore.getState().currentProjectSlug !== slug) return;
    void rereadListOnScreen(slug);
  }, 500));
}

// Every re-read of the list on screen (a socket signal's, a reconnect's) keeps the window on
// screen: the whole list if the last read asked for no limit, else that limit or the rows
// "load more" grew it to, whichever is larger (RU-03.1 v2 verify15 신규-A — a fixed first
// page shrank the overview's totals and folded the rows a panel had loaded; RU-09.1.2 v2 #52
// — a limitless re-read at every turn end swapped a paged list for the whole project's and
// dropped its "load more"). A content search's re-read is sized by its scan window instead.
function rereadListOnScreen(slug: string): Promise<void> {
  const { _listLimit, sessions, fetchSessions } = useSessionStore.getState();
  return fetchSessions(slug, _listLimit === undefined ? undefined : { limit: Math.max(_listLimit, pagedRowCount(sessions)) });
}

function registerStreamChangeListener() {
  if (listenerRegistered) return;

  try {
    const socket = getSocket();

    socket.on('session:stream-change', (data: { sessionId: string; active: boolean; projectSlug?: string | null }) => {
      const state = useSessionStore.getState();
      const knownRow = state.sessions.find((s) => s.sessionId === data.sessionId);
      const isKnownSession = knownRow !== undefined;
      state.updateSessionStreaming(data.sessionId, data.active);

      // Track socket-based streaming state changes (both start and end) with timestamp.
      // fetchSessions uses this to avoid overwriting fresher local state with stale API data.
      recentStreamChanges.set(data.sessionId, { active: data.active, at: Date.now() });

      // Refresh the list from the server when the stream ends (messageCount and
      // modified time are final) or when a session NOT in the list starts streaming —
      // there is no local card to move to the top, so pull it from the server, which
      // sorts streaming sessions first.
      // Use server-provided projectSlug (authoritative); fall back to currentProjectSlug
      // only when server didn't resolve the project (e.g., very short-lived session).
      // A row whose engine was undecided (opened, not sent to) learns it from the turn that
      // just started — the server's row now carries it (RU-09.1.2 v2 verify21 신규-B).
      if (!data.active || !isKnownSession || knownRow?.providerUnknown) {
        const slug = data.projectSlug ?? state.currentProjectSlug;
        if (slug) scheduleListRefresh(slug);
      }
    });

    socket.on('session:waiting-change', (data: { sessionId: string; waiting: boolean; projectSlug: string }) => {
      const state = useSessionStore.getState();
      if (state.currentProjectSlug === data.projectSlug) {
        state.updateSessionWaiting(data.sessionId, data.waiting);
      }
    });

    socket.on('session:question-change', (data: { sessionId: string; hasPendingQuestion: boolean; projectSlug: string }) => {
      const state = useSessionStore.getState();
      if (state.currentProjectSlug === data.projectSlug) {
        state.updateSessionPendingQuestion(data.sessionId, data.hasPendingQuestion);
      }
    });

    // RU-09.1.2 v2 #46: a row's turn started / stopped waiting for a person's answer.
    socket.on('session:awaiting-change', (data: { sessionId: string; awaitingAnswer: boolean; projectSlug: string }) => {
      const state = useSessionStore.getState();
      if (state.currentProjectSlug === data.projectSlug) {
        state.updateSessionAwaitingAnswer(data.sessionId, data.awaitingAnswer);
      }
    });

    socket.on('session:unread-change', (data: { sessionId: string; unread: boolean; projectSlug: string }) => {
      const state = useSessionStore.getState();
      recentUnreadChanges.set(data.sessionId, { unread: data.unread, at: Date.now() });
      if (state.currentProjectSlug === data.projectSlug) {
        state.updateSessionUnread(data.sessionId, data.unread);
      }
    });

    // SR-D v2 #14: a pin, rename or delete elsewhere (another screen, an AI tool) moves,
    // renames or removes rows — re-read the list (only if it is the one on screen).
    socket.on('session:list-change', (data: { projectSlug: string }) => {
      scheduleListRefresh(data.projectSlug);
    });

    // Story 53.2: runner ownership. In-list sessions update in place; an
    // acquisition for a session NOT in the list follows the stream-change
    // refetch idiom (the server sorts/decorates authoritatively). Releases of
    // unlisted sessions need no refetch — there is nothing to undecorate. A
    // release of a listed session clears the hold at once and re-reads the list:
    // the group it belongs to after the release is the server's judgement (RU-03.1
    // v2 verify19 신규-B — a debug hold with no trace left a stale group card).
    // The viewed conversation's owner follows the change whether it is in the
    // list or not (RU-03.2.1 v2 verify23 #29 — a release outside the list was dropped).
    socket.on('session:ownership-change', (data: { sessionId: string; projectSlug: string; owner: { instanceId: string; displayName?: string } | null }) => {
      const state = useSessionStore.getState();
      const isKnownSession = state.sessions.some((s) => s.sessionId === data.sessionId);
      // Story 53.3 (Task 4.6): timestamp the socket value so fetchSessions
      // can refuse to overwrite it with a staler in-flight API response.
      recentOwnerChanges.set(data.sessionId, { owner: data.owner, at: Date.now() });
      if (state.viewedRunnerOwner?.sessionId === data.sessionId) {
        state.setViewedRunnerOwner({ sessionId: data.sessionId, owner: data.owner });
      }
      if (isKnownSession) {
        state.updateSessionRunnerOwner(data.sessionId, data.owner);
        if (!data.owner) scheduleListRefresh(data.projectSlug);
      } else if (data.owner) {
        scheduleListRefresh(data.projectSlug);
      }
    });

    // RU-03.1 v2 #26: the list follows the project-room broadcasts above, and a
    // reconnect is a gap in them (the new socket re-enters the room only after
    // connecting). Re-read the list on screen on every reconnect — the first
    // connection has nothing to catch up on. One place for every screen that
    // shows this list (the sessions page, the chat screen's quick panel, the overview).
    let connectedBefore = socket.connected === true;
    socket.on('connect', () => {
      const wasReconnect = connectedBefore;
      connectedBefore = true;
      if (!wasReconnect) return;
      const slug = useSessionStore.getState().currentProjectSlug;
      if (!slug) return;
      void rereadListOnScreen(slug);
    });

    listenerRegistered = true;
  } catch {
    // Socket not ready yet; retry with bounded attempts
    if (++listenerRetryCount < MAX_LISTENER_RETRIES) {
      setTimeout(registerStreamChangeListener, 100);
    }
  }
}

// Register on next tick to ensure socket is initialized
setTimeout(registerStreamChangeListener, 0);
