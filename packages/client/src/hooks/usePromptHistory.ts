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
 * - Leaving the session (both session-switch and full unmount) flushes the
 *   current draft to the server synchronously, so no correcting write is left
 *   to an orphaned timer.
 * - The in-memory cache keeps an explicit empty-string entry ("tombstone") for
 *   sessions this tab has already interacted with, so a stale server GET can
 *   never override a draft we know is empty.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { sessionsApi } from '../services/api/sessions';
import { debugLogger } from '../utils/debugLogger';

const MAX_HISTORY = 50;
const SAVE_DEBOUNCE_MS = 500;

let saveTimer: ReturnType<typeof setTimeout> | null = null;

// Per-tab cache of the current draft for each session. An entry (even '')
// means "this tab knows this session's draft" and suppresses server override.
const draftCache = new Map<string, string>();

export function usePromptHistory(setContent?: (value: string) => void) {
  const { projectSlug, sessionId } = useParams<{ projectSlug: string; sessionId: string }>();
  const [historyIndex, setHistoryIndex] = useState(-1);
  // Reactive flag for "this session has at least one past prompt". Drives the
  // touch swipe-up hint — the ref-based cache below is not reactive, so a
  // separate state is needed to re-render the input's placeholder.
  const [hasHistory, setHasHistory] = useState(false);
  const draftRef = useRef('');
  const historyCache = useRef<string[]>([]);
  const currentKeyRef = useRef<string>('');
  const contentRef = useRef('');
  const prevProjectRef = useRef<string | undefined>();
  const prevSessionRef = useRef<string | undefined>();

  // Write history + current draft to the server for a specific session.
  const putToServer = useCallback((slug: string, sid: string) => {
    return sessionsApi.savePromptHistory(slug, sid, {
      history: historyCache.current.slice(-MAX_HISTORY),
      draft: contentRef.current.trim() || undefined,
    }).catch((err) => {
      debugLogger.error('Failed to save prompt history', { error: err instanceof Error ? err.message : String(err) });
    });
  }, []);

  // Immediate save — cancels any pending debounce so it becomes the last writer.
  const flushNow = useCallback((slug: string, sid: string) => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    void putToServer(slug, sid);
  }, [putToServer]);

  // Debounced save — used for frequent per-keystroke updates.
  const scheduleSave = useCallback((slug: string, sid: string) => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void putToServer(slug, sid);
    }, SAVE_DEBOUNCE_MS);
  }, [putToServer]);

  // Load from server when session changes; flush the previous session first.
  useEffect(() => {
    const key = `${projectSlug}:${sessionId}`;
    if (key === currentKeyRef.current) return;

    // Leaving the previous session — persist its draft immediately.
    const prevSlug = prevProjectRef.current;
    const prevSid = prevSessionRef.current;
    if (prevSlug && prevSid) {
      draftCache.set(`${prevSlug}:${prevSid}`, contentRef.current);
      flushNow(prevSlug, prevSid);
    } else if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }

    currentKeyRef.current = key;
    prevProjectRef.current = projectSlug;
    prevSessionRef.current = sessionId;

    setHistoryIndex(-1);
    draftRef.current = '';
    historyCache.current = [];
    setHasHistory(false);

    // Restore draft from cache instantly (authoritative for this tab).
    const cachedDraft = draftCache.get(key);
    const restored = cachedDraft ?? '';
    setContent?.(restored);
    contentRef.current = restored;

    if (!projectSlug || !sessionId) return;

    sessionsApi.getPromptHistory(projectSlug, sessionId)
      .then((data) => {
        if (currentKeyRef.current !== key) return;
        historyCache.current = data.history ?? [];
        setHasHistory(historyCache.current.length > 0);
        // Only trust the server draft when this tab has NO local knowledge of
        // the session (fresh load). Otherwise a stale file could resurrect a
        // draft we already cleared.
        if (setContent && cachedDraft === undefined && data.draft && !contentRef.current.trim()) {
          draftCache.set(key, data.draft);
          setContent(data.draft);
          contentRef.current = data.draft;
        }
      })
      .catch(() => {
        // Server unreachable — start with empty history
      });
  }, [projectSlug, sessionId, setContent, flushNow]);

  // Flush the current session's draft to the server when the input unmounts
  // (e.g. navigating away from the chat page to the session list / board).
  useEffect(() => {
    return () => {
      const slug = prevProjectRef.current;
      const sid = prevSessionRef.current;
      if (slug && sid) {
        draftCache.set(`${slug}:${sid}`, contentRef.current);
        flushNow(slug, sid);
      }
    };
  }, [flushNow]);

  const addToHistory = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed || !projectSlug || !sessionId) return;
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
      if (!projectSlug || !sessionId) return;
      draftCache.set(`${projectSlug}:${sessionId}`, content);
      scheduleSave(projectSlug, sessionId);
    },
    [projectSlug, sessionId, scheduleSave],
  );

  const clearDraft = useCallback(() => {
    contentRef.current = '';
    if (!projectSlug || !sessionId) return;
    // Keep an explicit empty tombstone so a stale server GET cannot restore it.
    draftCache.set(`${projectSlug}:${sessionId}`, '');
    // Persist the cleared state immediately (last writer wins over any pending
    // per-keystroke save).
    flushNow(projectSlug, sessionId);
  }, [projectSlug, sessionId, flushNow]);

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
  };
}
