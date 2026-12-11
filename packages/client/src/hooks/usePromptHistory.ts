/**
 * usePromptHistory - Terminal-like prompt history navigation with ArrowUp/Down
 *
 * Stores user-sent messages per session on the server.
 * Supports navigating through history with ArrowUp/Down keys,
 * preserving the current draft when entering history mode.
 *
 * Also persists the in-progress input draft per session (same file as history)
 * so it survives navigation between screens.
 *
 * Draft consistency guarantees (see the "resurrected draft" race):
 * - Clearing the draft on send writes an empty draft to the server IMMEDIATELY
 *   (not on the 500ms debounce), so the file never lags behind reality.
 * - Leaving the session flushes locally changed drafts/history immediately.
 *   Reading or abandoning a read never writes an empty placeholder over a
 *   saved draft (including StrictMode's initial setup/cleanup cycle).
 * - The in-memory cache keeps an explicit empty-string entry ("tombstone") for
 *   sessions this tab has already interacted with, so a stale server GET can
 *   never override a draft we know is empty.
 *
 * Unborn (not-yet-born) sessions: a new session's route UUID is minted fresh
 * on every "new session" entry, so a draft keyed by it would be unreachable
 * the moment the user navigates away. While the session is unborn, the draft
 * is saved to a per-project reserved slot (NEW_SESSION_DRAFT_ID) instead, and
 * restored into the next unborn session of the same project. The first send
 * births the session and consumes (clears) the slot; history always stays
 * keyed by the real session id.
 *
 * Save size: every save sends the whole recent history plus the draft, so one
 * oversized prompt would get every later save of the session refused. The
 * history and the draft each get their own byte budget instead — a prompt or
 * draft too big for it alone is left out of the saved copy (it stays in this
 * tab's history / input), and everything else keeps saving.
 *
 * Page unload: a reload, tab close or PWA exit kills the debounce timer with
 * the page, and React unmount cleanup does not run then — so a draft edited
 * <500ms before leaving used to revert to the older server copy on the next
 * load (RU-03.3 v2 #34). `pagehide` runs the pending save at once, with
 * `keepalive` so the request outlives the page. `beforeunload` runs it first
 * when a reload or close starts, while the page is still alive: a save started
 * on `pagehide` in a page a service worker controls never reached the server
 * (RU-13.3 v2 #39).
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { sessionsApi } from '../services/api/sessions';
import { debugLogger } from '../utils/debugLogger';

const MAX_HISTORY = 50;
const SAVE_DEBOUNCE_MS = 500;

// Reserved per-project prompt-history slot for the unborn-session draft.
// Never collides with real session ids (those are UUIDs). Exported for tests.
export const NEW_SESSION_DRAFT_ID = '_new';

let saveTimer: ReturnType<typeof setTimeout> | null = null;
// The save the debounce timer above would run. Kept beside the timer so a
// page about to go away can run it now instead of losing it with the timer.
let pendingSave: ((options?: { keepalive?: boolean }) => void) | null = null;

function cancelPendingSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  pendingSave = null;
  if (typeof window !== 'undefined') window.removeEventListener('beforeunload', runPendingSaveNow);
}

/** The pending save, now — the page is leaving. */
function runPendingSaveNow() {
  const run = pendingSave;
  cancelPendingSave();
  run?.({ keepalive: true });
}

// Browsers refuse a `keepalive` request whose body exceeds 64KiB. Exported for tests.
export const KEEPALIVE_BODY_LIMIT_BYTES = 64 * 1024;

// Last-chance save. `pagehide` also fires when the page enters the
// back/forward cache; a page restored from there simply saves again on the
// next edit, and leaving its "changed" flags set only means one more write on
// a later leave. The `beforeunload` listener is added only while a save is
// pending (scheduleSave): in some browsers any such listener keeps the page out
// of the back/forward cache.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', runPendingSaveNow);
}

// Per-half budget of a save, in UTF-8 bytes of the JSON the server receives.
// The server sizes this request's body at 5MB (freeTextJsonParser in the
// server's middleware/jsonBody.ts); history + draft at 1MiB each stays well
// under it, and keeps a save that runs on every pause in typing small.
// Exported for tests.
export const SAVE_BUDGET_BYTES = 1024 * 1024;

const utf8 = new TextEncoder();
const jsonBytes = (value: string) => utf8.encode(JSON.stringify(value)).length;

/**
 * The saved copy of the history: newest prompts first into the budget, kept in
 * order. A prompt too big on its own is skipped, not a reason to drop the
 * older ones behind it.
 */
function historyForSave(history: string[]): string[] {
  const kept: string[] = [];
  let left = SAVE_BUDGET_BYTES;
  for (let i = history.length - 1; i >= 0; i--) {
    const size = jsonBytes(history[i]) + 1; // + the separating comma
    if (size > left) continue;
    left -= size;
    kept.push(history[i]);
  }
  return kept.reverse();
}

function draftForSave(content: string): string | undefined {
  const draft = content.trim();
  return draft && jsonBytes(draft) <= SAVE_BUDGET_BYTES ? draft : undefined;
}

/**
 * The server's history followed by what this tab added before it arrived. The
 * server copy may already end with some of those prompts (a save that landed
 * before the read) — the overlap is counted once.
 */
function mergeHistory(server: string[], local: string[]): string[] {
  let overlap = Math.min(server.length, local.length);
  while (overlap > 0 && !local.slice(0, overlap).every((p, i) => p === server[server.length - overlap + i])) {
    overlap--;
  }
  let merged = [...server, ...local.slice(overlap)];
  // A prompt sent twice in a row is kept once (the addToHistory rule).
  merged = merged.filter((p, i) => i === 0 || p !== merged[i - 1]);
  return merged.slice(-MAX_HISTORY);
}

// Per-tab cache of the current draft for each session. An entry (even '')
// means "this tab knows this session's draft" and suppresses server override.
const draftCache = new Map<string, string>();

export function usePromptHistory(setContent?: (value: string) => void, isUnbornSession = false, enabled = true) {
  const params = useParams<{ projectSlug: string; sessionId: string }>();
  // Loading/error composers do not know whether the route is a real session.
  // With no persistence target they cannot read or overwrite either draft slot.
  const projectSlug = enabled ? params.projectSlug : undefined;
  const sessionId = enabled ? params.sessionId : undefined;
  const [historyIndex, setHistoryIndex] = useState(-1);
  // Reactive flag for "this session has at least one past prompt". Drives the
  // touch swipe-up hint — the ref-based cache below is not reactive, so a
  // separate state is needed to re-render the input's placeholder.
  const [hasHistory, setHasHistory] = useState(false);
  // RU-01.2.1 v2 verify41 #52: the conversation whose draft is in the box — at once from
  // this tab's copy, or once the server's saved draft has been read (a box with no copy
  // of it: a reload, a reopened browser, another device). The input box waits for it
  // before matching the box against what the writer-lock card resent.
  const [draftSettledKey, setDraftSettledKey] = useState<string | null>(null);
  const draftRef = useRef('');
  const historyCache = useRef<string[]>([]);
  const historyLocallyChangedRef = useRef(false);
  const draftLocallyChangedRef = useRef(false);
  const setContentRef = useRef(setContent);
  setContentRef.current = setContent;
  const currentKeyRef = useRef<string>('');
  const contentRef = useRef('');
  // Where the CURRENT input's draft belongs on the server: the real session id
  // for born sessions, the reserved NEW_SESSION_DRAFT_ID slot while unborn.
  const draftSlotRef = useRef<{ slug: string; sid: string } | null>(null);

  // Write history + current draft to the server for a specific session.
  // The new-session slot carries only a draft — never history — so a later
  // restore can't leak another session's ArrowUp history into a fresh session.
  const putToServer = useCallback((slug: string, sid: string, options: { keepalive?: boolean } = {}) => {
    const data = {
      history: sid === NEW_SESSION_DRAFT_ID ? [] : historyForSave(historyCache.current.slice(-MAX_HISTORY)),
      draft: draftForSave(contentRef.current),
    };
    // The server overwrites the whole file, so the body is never trimmed to fit
    // the keepalive limit (that would erase history) — a body too big for it
    // goes as a plain request instead, best effort while the page unloads.
    const keepalive = options.keepalive && utf8.encode(JSON.stringify(data)).length <= KEEPALIVE_BODY_LIMIT_BYTES;
    const request = keepalive
      ? sessionsApi.savePromptHistory(slug, sid, data, { keepalive: true })
      : sessionsApi.savePromptHistory(slug, sid, data);
    return request.catch((err) => {
      debugLogger.error('Failed to save prompt history', { error: err instanceof Error ? err.message : String(err) });
    });
  }, []);

  // Immediate save — cancels any pending debounce so it becomes the last writer.
  const flushNow = useCallback((slug: string, sid: string) => {
    cancelPendingSave();
    void putToServer(slug, sid);
  }, [putToServer]);

  // Debounced save — used for frequent per-keystroke updates.
  const scheduleSave = useCallback((slug: string, sid: string) => {
    cancelPendingSave();
    const run = (options?: { keepalive?: boolean }) => { void putToServer(slug, sid, options); };
    pendingSave = run;
    window.addEventListener('beforeunload', runPendingSaveNow);
    saveTimer = setTimeout(() => {
      cancelPendingSave();
      run();
    }, SAVE_DEBOUNCE_MS);
  }, [putToServer]);

  // Reset local state when the route changes; flush the previous session first.
  useEffect(() => {
    const key = `${projectSlug}:${sessionId}`;
    if (key === currentKeyRef.current) return;

    // Leaving the previous session — persist its draft immediately, into
    // whichever slot it was being saved to (real id, or the new-session slot).
    const prevSlot = draftSlotRef.current;
    if (prevSlot && (draftLocallyChangedRef.current || historyLocallyChangedRef.current)) {
      draftCache.set(`${prevSlot.slug}:${prevSlot.sid}`, contentRef.current);
      flushNow(prevSlot.slug, prevSlot.sid);
    } else {
      cancelPendingSave();
    }

    currentKeyRef.current = key;
    draftSlotRef.current = projectSlug && sessionId
      ? { slug: projectSlug, sid: isUnbornSession ? NEW_SESSION_DRAFT_ID : sessionId }
      : null;

    setHistoryIndex(-1);
    draftRef.current = '';
    historyCache.current = [];
    historyLocallyChangedRef.current = false;
    draftLocallyChangedRef.current = false;
    setHasHistory(false);

    // Restore draft from cache instantly (authoritative for this tab).
    const cachedDraft = draftCache.get(isUnbornSession ? `${projectSlug}:${NEW_SESSION_DRAFT_ID}` : key);
    const restored = cachedDraft ?? '';
    setContent?.(restored);
    contentRef.current = restored;
    // A born session this tab has no copy of fills from the server read below.
    setDraftSettledKey(projectSlug && sessionId && !isUnbornSession && cachedDraft === undefined ? null : key);
  }, [projectSlug, sessionId, isUnbornSession, setContent, flushNow]);

  // An unborn route UUID has no session history. Load the real history once
  // the session is born, including when its route stays unchanged.
  useEffect(() => {
    if (!projectSlug || !sessionId || isUnbornSession) return;
    const key = `${projectSlug}:${sessionId}`;
    let cancelled = false;

    sessionsApi.getPromptHistory(projectSlug, sessionId)
      .then((data) => {
        if (cancelled || currentKeyRef.current !== key) return;
        // The first send can precede this GET and its debounced sidecar write.
        // An older server response must not erase locally submitted prompts —
        // nor may those prompts erase it: the send's flush already wrote the
        // local list alone, so merge (server first, then what this tab added)
        // and write the merged list back (RU-03.3 v2 #12).
        const serverHistory = data.history ?? [];
        if (!historyLocallyChangedRef.current) {
          historyCache.current = serverHistory;
        } else if (serverHistory.length > 0) {
          historyCache.current = mergeHistory(serverHistory, historyCache.current);
          scheduleSave(projectSlug, sessionId);
        }
        setHasHistory(historyCache.current.length > 0);
        // Only trust the server draft when this tab has NO local knowledge of
        // the session (fresh load). Otherwise a stale file could resurrect a
        // draft we already cleared.
        if (setContentRef.current && !draftCache.has(key) && data.draft && !contentRef.current.trim()) {
          draftCache.set(key, data.draft);
          setContentRef.current(data.draft);
          contentRef.current = data.draft;
        }
        setDraftSettledKey(key);
      })
      .catch((err) => {
        debugLogger.error('Failed to load prompt history', { error: err instanceof Error ? err.message : String(err) });
        if (!cancelled && currentKeyRef.current === key) setDraftSettledKey(key);
      });
    return () => { cancelled = true; };
  }, [projectSlug, sessionId, isUnbornSession, scheduleSave]);

  // Unborn session — retarget the draft slot to the per-project new-session
  // slot and restore the project's pending new-session draft (once per
  // session key). Runs AFTER the reset effect above (source order), so on a
  // session change the slot default is already in place.
  const restoredNewDraftKeyRef = useRef<string>('');
  useEffect(() => {
    if (!projectSlug || !sessionId) return;
    if (!isUnbornSession) {
      // Born (or just birthed by the first send) — future drafts belong to
      // the real session id.
      if (draftSlotRef.current?.sid === NEW_SESSION_DRAFT_ID) {
        draftSlotRef.current = { slug: projectSlug, sid: sessionId };
      }
      return;
    }
    const sessionKey = `${projectSlug}:${sessionId}`;
    if (restoredNewDraftKeyRef.current === sessionKey) return;
    restoredNewDraftKeyRef.current = sessionKey;
    draftSlotRef.current = { slug: projectSlug, sid: NEW_SESSION_DRAFT_ID };

    const cacheKey = `${projectSlug}:${NEW_SESSION_DRAFT_ID}`;
    const cached = draftCache.get(cacheKey);
    if (cached !== undefined) {
      // This tab already knows the slot (tombstones included) — cache wins.
      if (cached && setContentRef.current && !contentRef.current.trim()) {
        setContentRef.current(cached);
        contentRef.current = cached;
      }
      return;
    }
    let cancelled = false;
    sessionsApi.getPromptHistory(projectSlug, NEW_SESSION_DRAFT_ID)
      .then((data) => {
        // Only restore while this is still the same unborn session and no
        // local knowledge of the slot appeared meanwhile.
        if (cancelled || currentKeyRef.current !== sessionKey) return;
        if (draftSlotRef.current?.sid !== NEW_SESSION_DRAFT_ID) return;
        if (draftCache.get(cacheKey) !== undefined) return;
        if (setContentRef.current && data.draft && !contentRef.current.trim()) {
          draftCache.set(cacheKey, data.draft);
          setContentRef.current(data.draft);
          contentRef.current = data.draft;
        }
      })
      .catch((err) => {
        debugLogger.error('Failed to load new-session draft', { error: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
      // StrictMode repeats setup after cleanup. Let the next setup issue its
      // own read instead of relying on the cancelled request to restore input.
      if (restoredNewDraftKeyRef.current === sessionKey) restoredNewDraftKeyRef.current = '';
    };
  }, [isUnbornSession, projectSlug, sessionId]);

  // Flush the current session's draft to the server when the input unmounts
  // (e.g. navigating away from the chat page to the session list / board).
  useEffect(() => {
    return () => {
      const slot = draftSlotRef.current;
      if (slot && (draftLocallyChangedRef.current || historyLocallyChangedRef.current)) {
        draftCache.set(`${slot.slug}:${slot.sid}`, contentRef.current);
        flushNow(slot.slug, slot.sid);
      }
    };
  }, [flushNow]);

  const addToHistory = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed || !projectSlug || !sessionId) return;
      historyLocallyChangedRef.current = true;
      // A valid prompt means this session now has recallable history.
      setHasHistory(true);

      const history = historyCache.current;
      // Avoid consecutive duplicates. The correcting draft write still happens
      // via clearDraft() in the caller, so no save is needed here.
      if (history.length > 0 && history[history.length - 1] === trimmed) {
        setHistoryIndex(-1);
        draftRef.current = '';
        return;
      }
      history.push(trimmed);
      // Trim to max
      if (history.length > MAX_HISTORY) {
        historyCache.current = history.slice(-MAX_HISTORY);
      }
      setHistoryIndex(-1);
      draftRef.current = '';
      scheduleSave(projectSlug, sessionId);
    },
    [projectSlug, sessionId, scheduleSave],
  );

  const navigateUp = useCallback(
    (currentContent: string): string | null => {
      const history = historyCache.current;
      if (history.length === 0) return null;

      if (historyIndex === -1) {
        // Entering history mode - save current input as draft
        draftRef.current = currentContent;
        const newIndex = history.length - 1;
        setHistoryIndex(newIndex);
        return history[newIndex];
      } else if (historyIndex > 0) {
        const newIndex = historyIndex - 1;
        setHistoryIndex(newIndex);
        return history[newIndex];
      }
      return null; // Already at oldest entry
    },
    [historyIndex],
  );

  const navigateDown = useCallback((): string | null => {
    const history = historyCache.current;
    if (historyIndex === -1) return null; // Not in history mode

    if (historyIndex < history.length - 1) {
      const newIndex = historyIndex + 1;
      setHistoryIndex(newIndex);
      return history[newIndex];
    } else {
      // Past the newest entry - restore draft
      setHistoryIndex(-1);
      return draftRef.current;
    }
  }, [historyIndex]);

  const resetNavigation = useCallback(() => {
    if (historyIndex !== -1) {
      setHistoryIndex(-1);
      draftRef.current = '';
    }
  }, [historyIndex]);

  // Snapshot of the current history (oldest → newest). Used by touch UIs that
  // show the whole list at once instead of stepping with ArrowUp/Down.
  const getHistory = useCallback((): string[] => {
    return historyCache.current.slice();
  }, []);

  const saveDraft = useCallback(
    (content: string) => {
      contentRef.current = content;
      const slot = draftSlotRef.current;
      if (!slot) return;
      draftLocallyChangedRef.current = true;
      draftCache.set(`${slot.slug}:${slot.sid}`, content);
      scheduleSave(slot.slug, slot.sid);
    },
    [scheduleSave],
  );

  const clearDraft = useCallback(() => {
    contentRef.current = '';
    const slot = draftSlotRef.current;
    if (!slot) return;
    draftLocallyChangedRef.current = true;
    // Keep an explicit empty tombstone so a stale server GET cannot restore it.
    draftCache.set(`${slot.slug}:${slot.sid}`, '');
    if (slot.sid === NEW_SESSION_DRAFT_ID) {
      // First send is birthing the session. Clear the shared new-session slot
      // WITHOUT flushNow — the shared debounce timer may hold addToHistory's
      // save for the REAL session id, and cancelling it would drop that
      // history write. Then hand future drafts to the real id.
      void putToServer(slot.slug, NEW_SESSION_DRAFT_ID);
      if (projectSlug && sessionId) {
        draftCache.set(`${projectSlug}:${sessionId}`, '');
        draftSlotRef.current = { slug: projectSlug, sid: sessionId };
      }
    } else {
      // Persist the cleared state immediately (last writer wins over any
      // pending per-keystroke save).
      flushNow(slot.slug, slot.sid);
    }
  }, [projectSlug, sessionId, flushNow, putToServer]);

  return {
    addToHistory,
    navigateUp,
    navigateDown,
    resetNavigation,
    getHistory,
    hasHistory,
    isNavigating: historyIndex !== -1,
    saveDraft,
    clearDraft,
    draftSettled: draftSettledKey === `${projectSlug}:${sessionId}`,
  };
}
