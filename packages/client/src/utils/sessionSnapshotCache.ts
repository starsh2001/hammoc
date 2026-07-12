/**
 * Session snapshot cache — a browser-local "last seen" CLI screen frame per session, used to
 * paint the CLI mirror INSTANTLY on (re)entry / reconnect / mobile sleep-wake, BEFORE the
 * server's authoritative `cli:screen-frame` arrives over the wire.
 *
 * Why this exists: the CLI mirror is memory-only. A refresh, a new tab, or a phone waking from
 * sleep therefore starts blank until a full WebSocket round-trip completes — and the CLI screen
 * frame is the heaviest payload of all (a whole ANSI screen). This cache removes that blank gap
 * by pre-painting what this browser last saw.
 *
 * Safe under multi-browser sync: it is a pure OPTIMISTIC pre-paint, never a source of truth. The
 * server stays authoritative, and the first `cli:screen-frame` overwrites whatever we restored
 * (stale-while-revalidate). A snapshot is only ever shown to the same browser that wrote it and
 * is never sent anywhere, so it cannot diverge other clients.
 *
 * NOTE: this cache once also held the chat transcript for a message-area pre-paint on session
 * entry. That was removed on purpose — when the conversation had advanced since the last visit,
 * the stale transcript painted first and the missing turns popped in a beat later (two-stage
 * render). The message area now shows its loading skeleton until the server's `stream:history`
 * arrives, then renders once. The version bump below discards old transcript-bearing entries.
 *
 * Storage: a single localStorage key holding the most-recent N sessions (LRU). The whole key is
 * size-capped so it stays well under the ~5MB localStorage budget. Writes are debounced and
 * best-effort (storage disabled / quota exceeded degrades silently to "no pre-paint", never an
 * error).
 */

const STORAGE_KEY = 'hammoc-session-snapshot';
const VERSION = 2;
/** Keep at most this many sessions (LRU by last-write time). */
const MAX_SESSIONS = 5;
/** Hard ceiling on the serialized key so we never crowd out other localStorage users. */
const MAX_TOTAL_BYTES = 1_500_000;
/** Coalesce bursts of saves (every ~100ms frame refresh calls saveFrameSnapshot). */
const SAVE_DEBOUNCE_MS = 800;

export interface SessionSnapshot {
  /** Last CLI mirror screen frame (serialized ANSI). */
  frame: string;
  /** Last-write epoch ms — drives LRU eviction. */
  ts: number;
}

interface CacheShape {
  version: number;
  sessions: Record<string, SessionSnapshot>;
}

function emptyCache(): CacheShape {
  return { version: VERSION, sessions: {} };
}

// One-time boot cleanup at module load: drop a stale-version or corrupt cache eagerly.
// readCache() below does this too, but it only runs when the CLI mirror actually touches a
// snapshot — SDK-only browsers would otherwise carry the dead v1 transcript blob (up to
// ~1.5MB) in localStorage forever.
try {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw && (JSON.parse(raw) as CacheShape | null)?.version !== VERSION) {
    localStorage.removeItem(STORAGE_KEY);
  }
} catch {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage disabled — nothing to clean
  }
}

function safeStringify(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function readCache(): CacheShape {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyCache();
    const parsed = JSON.parse(raw) as CacheShape;
    if (!parsed || parsed.version !== VERSION || typeof parsed.sessions !== 'object' || parsed.sessions === null) {
      // Stale-version entry (e.g. the v1 transcript-bearing cache, up to ~1.5MB). Delete it
      // eagerly: SDK-only browsers never write frames, so without this it would sit in
      // localStorage forever as dead weight.
      localStorage.removeItem(STORAGE_KEY);
      return emptyCache();
    }
    return parsed;
  } catch {
    // Corrupt JSON / disabled storage — start fresh rather than throwing into the render path.
    return emptyCache();
  }
}

function writeCache(cache: CacheShape): void {
  // LRU prune: keep only the most-recent MAX_SESSIONS sessions by ts.
  let entries = Object.entries(cache.sessions).sort((a, b) => b[1].ts - a[1].ts);
  if (entries.length > MAX_SESSIONS) entries = entries.slice(0, MAX_SESSIONS);

  // Size guard: if the serialized key is too large, drop the oldest sessions until it fits
  // (or only one remains — a single oversized session is still better than no pre-paint).
  let next: CacheShape = { version: VERSION, sessions: Object.fromEntries(entries) };
  let serialized = safeStringify(next);
  while (serialized !== null && serialized.length > MAX_TOTAL_BYTES && entries.length > 1) {
    entries = entries.slice(0, entries.length - 1);
    next = { version: VERSION, sessions: Object.fromEntries(entries) };
    serialized = safeStringify(next);
  }
  if (serialized === null) return;
  try {
    localStorage.setItem(STORAGE_KEY, serialized);
  } catch {
    // QuotaExceeded or storage disabled — best-effort; a missed pre-paint is harmless.
  }
}

// --- Debounced write buffer -------------------------------------------------
// Pending per-session frames not yet flushed to localStorage. loadSnapshot() merges these so a
// remount immediately after a save still sees the latest, even before the debounce fires.
let pending: Record<string, string> = {};
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(flushSnapshotsNow, SAVE_DEBOUNCE_MS);
}

/** Flush any buffered snapshot writes to localStorage immediately (also used by tests). */
export function flushSnapshotsNow(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const updates = pending;
  pending = {};
  if (Object.keys(updates).length === 0) return;

  const cache = readCache();
  for (const [sessionId, frame] of Object.entries(updates)) {
    cache.sessions[sessionId] = { frame, ts: Date.now() };
  }
  writeCache(cache);
}

/** Cache the latest CLI mirror screen frame for a session. */
export function saveFrameSnapshot(sessionId: string, frame: string): void {
  if (!sessionId) return;
  pending[sessionId] = frame;
  scheduleFlush();
}

/** Return this browser's last-seen snapshot for a session, merging un-flushed pending writes. */
export function loadSnapshot(sessionId: string): SessionSnapshot | null {
  if (!sessionId) return null;
  const stored = readCache().sessions[sessionId];
  const pend = pending[sessionId];
  if (!stored && pend === undefined) return null;
  return {
    frame: pend !== undefined ? pend : stored.frame,
    ts: stored?.ts ?? Date.now(),
  };
}

/** Test helper — clear the buffer and the persisted key. */
export function __resetSnapshotCacheForTests(): void {
  pending = {};
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
