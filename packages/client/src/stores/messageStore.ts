/**
 * Message Store - Zustand store for session history messages
 * Story 27.1: Simplified to receive messages exclusively via WebSocket.
 * setMessages() is the primary API — "store whatever the server sends."
 */

import { create } from 'zustand';
import type { HistoryMessage, HistoryPrefixSummary, ImageRef, StreamHistoryPrefixPayload } from '@hammoc/shared';
import { messagesEqual, wireEqual } from '@hammoc/shared';
import { generateUUID } from '../utils/uuid';
import { debugLog } from '../utils/debugLogger';
import { getSocket } from '../services/socket';

/** History delivery failure kind — maps 1:1 onto ErrorState's errorType axis.
 *  'timeout': no server response to session:join (watchdog timeout — the
 *             watchdog keeps auto-retrying behind this error state).
 *  'server': the server answered but could not read the transcript. */
export type HistoryLoadError = 'timeout' | 'server';

/**
 * Story 66.4 (SM decision 5): where the open conversation's history stands.
 * 'unknown' (just opened) and 'loading' (asked, or the server said it is reading)
 * look the same — the skeleton. 'loaded' / 'empty' are the server's word (its
 * history, or a turn end's); only 'empty' may show the new-session view. 'failed'
 * is a timeout or a server read failure. The join's stream:status never moves it:
 * a status can come before the history (a running turn's join), and the old rule —
 * status ends loading — drew the new-session view over conversations with history.
 * null = no conversation open.
 */
export type HistoryLoadState = 'unknown' | 'loading' | 'loaded' | 'empty' | 'failed';

/** The server's history (or a turn end's) has been placed — the list is the conversation. */
export function isHistorySettled(state: HistoryLoadState | null): boolean {
  return state === 'loaded' || state === 'empty';
}

/** The latest readable timestamp among `messages` (-Infinity when there is none). */
function newestTimestamp(messages: HistoryMessage[]): number {
  let newest = -Infinity;
  for (const m of messages) {
    const at = Date.parse(m.timestamp);
    if (at > newest) newest = at;
  }
  return newest;
}

/** The load state and the two values its readers have always used, kept in step. */
function loadFields(loadState: HistoryLoadState | null, error: HistoryLoadError | null = null) {
  return {
    loadState,
    isLoading: loadState === 'unknown' || loadState === 'loading',
    error: loadState === 'failed' ? error : null,
  };
}

interface MessageState {
  messages: HistoryMessage[];
  currentProjectSlug: string | null;
  currentSessionId: string | null;
  /** Story 66.4: the five-state history status (null = no conversation open). */
  loadState: HistoryLoadState | null;
  /** Derived from loadState — unknown or loading (the skeleton). */
  isLoading: boolean;
  /** Derived from loadState — the failure's kind while it is 'failed'. Distinguishes
   *  "transcript unknown" from "legitimately empty session" so an existing session never
   *  renders the new-session view (from which a send would skip resume). */
  error: HistoryLoadError | null;
  /** Story 66.4: counts the server's read-progress notices for the open conversation —
   *  the history watchdog restarts its clocks on each (the read is moving, not stuck). */
  historyProgress: number;
  /** Story 57.3: index of the first canonical message the list holds — 0 = the
   *  whole conversation; > 0 = earlier messages exist on the server. */
  windowStart: number;
  /** Story 57.3: the server's summary of the conversation before windowStart
   *  (null when windowStart is 0) — whole-conversation views combine it with the list. */
  prefixSummary: HistoryPrefixSummary | null;
  /** Story 57.3: an earlier page is on its way. */
  isLoadingPrefix: boolean;
}

/** Story 57.3: the window a server canonical was sent as. */
export interface HistoryWindowState {
  windowStart: number;
  prefix: HistoryPrefixSummary | null;
}

/** Story 57.3: no window — the canonical is whole (older server, turn-end full form). */
export const WHOLE_HISTORY: HistoryWindowState = { windowStart: 0, prefix: null };

interface MessageActions {
  /** Replace all messages with server-authoritative data (a turn end's canonical).
   *  Story 57.3: `window` = where that canonical starts; omitted = the window is unchanged.
   *  Story 66.4: settles the load state — 'loaded', or 'empty' for no messages. */
  setMessages: (messages: HistoryMessage[], window?: HistoryWindowState) => void;
  /**
   * Story 66.4: the conversation's history arrived (stream:history — empty = the server's
   * word that there is none). Before the first history the list holds only what a running
   * turn's replay and live events put there (opening clears it), and the server cuts the
   * history at that turn's start — so it goes IN FRONT of them. Once settled, a history
   * replaces the list (a re-join's answer) — unless `afterReplay`: it comes while a running turn
   * whose join said the history follows its replay still runs (QA REL-001 · REL-003). Then it
   * replaces the list's earlier entries only, and goes in front of the entries newer than it —
   * the running turn's, which that replay found already on screen and did not add again.
   */
  receiveHistory: (messages: HistoryMessage[], window?: HistoryWindowState, afterReplay?: boolean) => void;
  /** Story 66.4: a conversation opens — empty when this tab just made its id (SM decision 6),
   *  else unknown until the server answers. */
  openSession: (projectSlug: string, sessionId: string, created: boolean) => void;
  /** Story 66.4: the join went out or the server said it is reading — unknown → loading
   *  (a settled or failed state stays as it is). */
  markHistoryLoading: (sessionId: string) => void;
  /** Story 66.4: a manual retry — back to loading (the watchdog re-arms). */
  retryHistoryLoad: (sessionId: string) => void;
  /** Story 66.4: the server reported read progress for this conversation. */
  noteHistoryProgress: (sessionId: string) => void;
  clearMessages: () => void;
  /** Add a user message from server user:message event */
  addUserMessage: (content: string, images?: ImageRef[], timestamp?: string) => void;
  /** Add multiple messages in batch (used by completeStreaming) */
  addMessages: (newMessages: HistoryMessage[]) => void;
  /** Mark history delivery for a session as failed. No-op unless that session is still the
   *  current one — and (Story 66.4) unless its history is still outstanding: a late failure
   *  never takes down a conversation the screen already shows. */
  setLoadError: (sessionId: string, kind: HistoryLoadError) => void;
  /**
   * Story 57.3: ask the server for the page before the window (one request per
   * session at a time — a second call shares the pending one). `toolUseId`
   * stretches the page back to that tool's card. Resolves true once the page is
   * prepended, false when there was nothing to ask, or it came back stale /
   * mismatched / never (10s).
   */
  requestEarlierMessages: (toolUseId?: string) => Promise<boolean>;
  /** Story 57.3: stream:history-prefix handler. */
  receiveHistoryPrefix: (data: StreamHistoryPrefixPayload) => void;
}

type MessageStore = MessageState & MessageActions;

/**
 * Story 57.2: the canonical the server last sent this client, kept apart from the
 * rendered list — that list also carries locally-appended entries (broadcast user
 * messages, salvaged segments, completed segments, the abort card) the server's
 * canonical does not, so it cannot be a diff base. Turn-end diffs apply to THIS.
 * Module state, not store state: it never drives a render.
 */
export interface CanonicalBaseline {
  sessionId: string;
  edition: number;
  /** Story 57.3: index of messages[0] in the server's canonical (0 = the whole array).
   *  Turn-end diffs are in whole-canonical coordinates and get shifted by this. */
  windowStart: number;
  messages: HistoryMessage[];
}

let canonicalBaseline: CanonicalBaseline | null = null;

export function getCanonicalBaseline(): CanonicalBaseline | null {
  return canonicalBaseline;
}

/** null clears it (left/switched session, disconnect, or a full send without an edition). */
export function setCanonicalBaseline(baseline: CanonicalBaseline | null): void {
  canonicalBaseline = baseline;
}

/** Story 57.3: the earlier-page request in flight (one at a time). */
interface PendingPrefixRequest {
  sessionId: string;
  promise: Promise<boolean>;
  settle: (applied: boolean) => void;
}

let pendingPrefix: PendingPrefixRequest | null = null;

/** No answer within this → give up (the next top-reach / button press asks again). */
export const PREFIX_REQUEST_TIMEOUT = 10_000;

function dropPendingPrefix(): void {
  pendingPrefix?.settle(false);
  pendingPrefix = null;
}

/** Story 57.3: abandon an earlier-page request whose answer can no longer come
 *  (disconnect, session switch) and clear the loading flag. */
export function resetHistoryPrefixRequest(): void {
  dropPendingPrefix();
  useMessageStore.setState({ isLoadingPrefix: false });
}

export const useMessageStore = create<MessageStore>((set, get) => ({
  // State
  messages: [],
  currentProjectSlug: null,
  currentSessionId: null,
  ...loadFields(null),
  historyProgress: 0,
  windowStart: 0,
  prefixSummary: null,
  isLoadingPrefix: false,

  setMessages: (messages: HistoryMessage[], window?: HistoryWindowState) => {
    const state = get();
    const current = state.messages;
    const windowFields = window ? { windowStart: window.windowStart, prefixSummary: window.prefix } : {};
    const settled = loadFields(messages.length > 0 ? 'loaded' : 'empty');

    // Skip no-op: every message wire-equal (common on reconnect/re-join).
    // Story 57.2: full equality, not ids alone — a message whose id is unchanged
    // but whose content changed (a tool result merged later) must still replace.
    if (
      current.length === messages.length &&
      current.length > 0 &&
      current.every((m, i) => messagesEqual(m, messages[i]))
    ) {
      debugLog.message('setMessages skipped (no change)', { count: messages.length });
      const windowChanged = !!window && (state.windowStart !== window.windowStart || !wireEqual(state.prefixSummary, window.prefix));
      // Story 66.4: the same list still settles a state that was waiting for it.
      if (windowChanged || state.loadState !== settled.loadState) {
        set({ ...(windowChanged ? windowFields : {}), ...settled });
      }
      return;
    }

    debugLog.message('setMessages called', {
      count: messages.length,
      types: messages.map(m => m.type),
    });

    // Story 27.2: Server always provides ImageRef with URL in both
    // user:message and stream:history / stream:complete-messages,
    // so client-side image preservation is no longer needed.
    set({ messages, ...settled, ...windowFields });
  },

  receiveHistory: (messages: HistoryMessage[], window?: HistoryWindowState, afterReplay = false) => {
    const state = get();
    const outstanding = state.loadState === 'unknown' || state.loadState === 'loading' || state.loadState === 'failed';
    if (!(outstanding || afterReplay) || state.messages.length === 0) {
      get().setMessages(messages, window);
      return;
    }
    // The running turn's entries (its prompt bubble from the replay, turns it completed)
    // stay after the history they follow. A screen that already showed the conversation also
    // holds its earlier entries, which this history replaces — only the entries newer than the
    // history are the running turn's. A turn that ended while the screen was away is in the
    // history now, so its bubble here is not newer and does not show twice (QA REL-001).
    const historyIds = new Set(messages.map((m) => m.id));
    const newest = outstanding ? -Infinity : newestTimestamp(messages);
    const turnEntries = state.messages.filter((m) => !historyIds.has(m.id) && !(Date.parse(m.timestamp) <= newest));
    if (turnEntries.length === 0) {
      get().setMessages(messages, window);
      return;
    }
    debugLog.message('history placed before the running turn', { history: messages.length, kept: turnEntries.length, settled: !outstanding });
    set({
      messages: [...messages, ...turnEntries],
      ...loadFields(messages.length > 0 ? 'loaded' : 'empty'),
      ...(window ? { windowStart: window.windowStart, prefixSummary: window.prefix } : {}),
    });
  },

  openSession: (projectSlug: string, sessionId: string, created: boolean) => {
    set({
      currentProjectSlug: projectSlug,
      currentSessionId: sessionId,
      // Clear any prior session's messages so a self-navigation to a new
      // sessionId (e.g. from an overlay panel like QuickGitPanel, which does
      // not remount ChatPage) starts empty. stream:history overwrites this for
      // existing sessions; for a brand-new session it stays empty, which the
      // URL task-param auto-send depends on (messages.length === 0 guard).
      messages: [],
      // A load state (and error) belongs to the PREVIOUS session — never carried across.
      ...loadFields(created ? 'empty' : 'unknown'),
      historyProgress: 0,
      // Story 57.3: so is the history window.
      windowStart: 0,
      prefixSummary: null,
    });
  },

  markHistoryLoading: (sessionId: string) => {
    const state = get();
    if (state.currentSessionId !== sessionId || state.loadState !== 'unknown') return;
    set(loadFields('loading'));
  },

  retryHistoryLoad: (sessionId: string) => {
    if (get().currentSessionId !== sessionId) return;
    set(loadFields('loading'));
  },

  noteHistoryProgress: (sessionId: string) => {
    if (get().currentSessionId !== sessionId) return;
    set((state) => ({ historyProgress: state.historyProgress + 1 }));
  },

  clearMessages: () => {
    canonicalBaseline = null;
    dropPendingPrefix();
    set({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      ...loadFields(null),
      historyProgress: 0,
      windowStart: 0,
      prefixSummary: null,
      isLoadingPrefix: false,
    });
  },

  addUserMessage: (content: string, images?: ImageRef[], timestamp?: string) => {
    const trimmed = content.trim();
    const ts = timestamp ?? new Date().toISOString();

    const message: HistoryMessage = {
      id: `user-${generateUUID()}`,
      type: 'user',
      content: trimmed,
      timestamp: ts,
      ...(images && images.length > 0 ? { images } : {}),
    };
    set((state) => ({ messages: [...state.messages, message] }));
  },

  addMessages: (newMessages: HistoryMessage[]) => {
    if (newMessages.length === 0) return;
    set((state) => {
      const existingIds = new Set(state.messages.map((m) => m.id));
      const uniqueNewMessages = newMessages.filter((m) => !existingIds.has(m.id));
      if (uniqueNewMessages.length === 0) return state;
      return { messages: [...state.messages, ...uniqueNewMessages] };
    });
  },

  setLoadError: (sessionId: string, kind: HistoryLoadError) => {
    // Guard against a stale watchdog firing after the user already switched sessions.
    const state = get();
    if (state.currentSessionId !== sessionId) return;
    if (isHistorySettled(state.loadState)) {
      debugLog.message('setLoadError ignored — the history is already shown', { sessionId, kind, loadState: state.loadState });
      return;
    }
    debugLog.message('setLoadError', { sessionId, kind });
    set(loadFields('failed', kind));
  },

  requestEarlierMessages: (toolUseId?: string) => {
    const sessionId = get().currentSessionId;
    if (pendingPrefix && pendingPrefix.sessionId === sessionId) return pendingPrefix.promise;
    // A request left over from another session can only come back mismatched.
    dropPendingPrefix();
    const base = canonicalBaseline;
    const socket = getSocket();
    if (!sessionId || !base || base.sessionId !== sessionId || base.windowStart <= 0 || !socket.connected) {
      return Promise.resolve(false);
    }
    let settle!: (applied: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (pendingPrefix?.promise !== promise) return;
        debugLog.message('history prefix timed out', { sessionId });
        pendingPrefix = null;
        set({ isLoadingPrefix: false });
        resolve(false);
      }, PREFIX_REQUEST_TIMEOUT);
      settle = (applied) => { clearTimeout(timer); resolve(applied); };
    });
    pendingPrefix = { sessionId, promise, settle };
    set({ isLoadingPrefix: true });
    socket.emit('stream:load-prefix', {
      sessionId,
      edition: base.edition,
      before: base.windowStart,
      ...(toolUseId && { toolUseId }),
    });
    return promise;
  },

  receiveHistoryPrefix: (data: StreamHistoryPrefixPayload) => {
    const pending = pendingPrefix;
    if (!pending || pending.sessionId !== data.sessionId) return;
    pendingPrefix = null;
    const base = canonicalBaseline;
    // Applies only onto the exact window it was asked for: same session, same
    // edition, and the page ends where the window starts. Anything else (stale,
    // a turn end or resync moved the baseline meanwhile) is dropped — the next
    // request asks against the new baseline.
    if (
      data.stale || !base || base.sessionId !== data.sessionId || base.edition !== data.edition
      || data.start + data.messages.length !== base.windowStart
    ) {
      debugLog.message('history prefix dropped', { sessionId: data.sessionId, stale: !!data.stale });
      set({ isLoadingPrefix: false });
      pending.settle(false);
      return;
    }
    canonicalBaseline = { ...base, windowStart: data.start, messages: [...data.messages, ...base.messages] };
    // Prepend and clear the loading flag in ONE update: the list's scroll keeper
    // measures the new height on the flag's falling edge.
    set((state) => ({
      messages: [...data.messages, ...state.messages],
      windowStart: data.start,
      prefixSummary: data.prefix ?? null,
      isLoadingPrefix: false,
    }));
    pending.settle(true);
  },
}));
