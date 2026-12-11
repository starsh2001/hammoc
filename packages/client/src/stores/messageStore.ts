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

interface MessageState {
  messages: HistoryMessage[];
  currentProjectSlug: string | null;
  currentSessionId: string | null;
  isLoading: boolean;
  /** Non-null when history delivery FAILED — distinguishes "transcript unknown"
   *  from "legitimately empty session" so an existing session never renders the
   *  new-session view (from which a send would skip resume). */
  error: HistoryLoadError | null;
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
  /** Replace all messages with server-authoritative data (stream:history / stream:complete-messages).
   *  Story 57.3: `window` = where that canonical starts; omitted = the window is unchanged. */
  setMessages: (messages: HistoryMessage[], window?: HistoryWindowState) => void;
  clearMessages: () => void;
  /** Add a user message from server user:message event */
  addUserMessage: (content: string, images?: ImageRef[], timestamp?: string) => void;
  /** Add multiple messages in batch (used by completeStreaming) */
  addMessages: (newMessages: HistoryMessage[]) => void;
  /** Mark history delivery for a session as failed. No-op unless that session is still the current one. */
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
  isLoading: false,
  error: null,
  windowStart: 0,
  prefixSummary: null,
  isLoadingPrefix: false,

  setMessages: (messages: HistoryMessage[], window?: HistoryWindowState) => {
    const state = get();
    const current = state.messages;
    const windowFields = window ? { windowStart: window.windowStart, prefixSummary: window.prefix } : {};

    // Skip no-op: every message wire-equal (common on reconnect/re-join).
    // Story 57.2: full equality, not ids alone — a message whose id is unchanged
    // but whose content changed (a tool result merged later) must still replace.
    if (
      current.length === messages.length &&
      current.length > 0 &&
      current.every((m, i) => messagesEqual(m, messages[i]))
    ) {
      debugLog.message('setMessages skipped (no change)', { count: messages.length });
      if (window && (state.windowStart !== window.windowStart || !wireEqual(state.prefixSummary, window.prefix))) {
        set(windowFields);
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
    set({ messages, isLoading: false, error: null, ...windowFields });
  },

  clearMessages: () => {
    canonicalBaseline = null;
    dropPendingPrefix();
    set({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      isLoading: false,
      error: null,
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
    if (get().currentSessionId !== sessionId) return;
    debugLog.message('setLoadError', { sessionId, kind });
    set({ isLoading: false, error: kind });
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
