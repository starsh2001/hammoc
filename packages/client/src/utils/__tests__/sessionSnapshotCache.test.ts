/**
 * sessionSnapshotCache tests — the browser-local pre-paint cache for the CLI mirror screen frame
 * that removes the blank gap on refresh / reconnect / mobile sleep-wake. (The transcript snapshot
 * this cache once held was removed: the message area now waits for stream:history and renders once.)
 *
 * Date.now is stubbed to a monotonic counter so LRU ordering is deterministic (real Date.now can
 * return the same ms for back-to-back writes, making eviction order ambiguous).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  saveFrameSnapshot,
  loadSnapshot,
  flushSnapshotsNow,
  __resetSnapshotCacheForTests,
} from '../sessionSnapshotCache';

describe('sessionSnapshotCache', () => {
  beforeEach(() => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now++);
    __resetSnapshotCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips a CLI screen frame after flush', () => {
    saveFrameSnapshot('s1', 'FRAME');
    flushSnapshotsNow();
    expect(loadSnapshot('s1')?.frame).toBe('FRAME');
  });

  it('returns null for an unknown session', () => {
    expect(loadSnapshot('nope')).toBeNull();
  });

  it('overwrites with the most recent frame for the same session', () => {
    saveFrameSnapshot('s1', 'OLD');
    flushSnapshotsNow();
    saveFrameSnapshot('s1', 'NEW');
    flushSnapshotsNow();
    expect(loadSnapshot('s1')?.frame).toBe('NEW');
  });

  it('makes a pending (un-flushed) write visible immediately on load', () => {
    saveFrameSnapshot('s1', 'PENDING');
    // intentionally NOT flushed — a remount right after a save must still see the latest
    expect(loadSnapshot('s1')?.frame).toBe('PENDING');
  });

  it('evicts the least-recently-written session beyond the cap (LRU)', () => {
    for (let i = 0; i < 6; i++) {
      saveFrameSnapshot(`s${i}`, `F${i}`);
      flushSnapshotsNow();
    }
    expect(loadSnapshot('s0')).toBeNull(); // oldest evicted (cap is 5)
    expect(loadSnapshot('s5')).not.toBeNull(); // newest kept
  });

  it('discards AND deletes a previous-version persisted cache (transcript-era entries)', () => {
    localStorage.setItem(
      'hammoc-session-snapshot',
      JSON.stringify({ version: 1, sessions: { s1: { messages: [{ id: 'm' }], frame: 'F', ts: 1 } } }),
    );
    expect(loadSnapshot('s1')).toBeNull();
    // the stale blob (up to ~1.5MB of dead transcript) must not linger in localStorage
    expect(localStorage.getItem('hammoc-session-snapshot')).toBeNull();
  });

  it('recovers from a corrupt persisted value', () => {
    localStorage.setItem('hammoc-session-snapshot', '{not json');
    expect(loadSnapshot('s1')).toBeNull();
    // and a subsequent save still works
    saveFrameSnapshot('s1', 'OK');
    flushSnapshotsNow();
    expect(loadSnapshot('s1')?.frame).toBe('OK');
  });
});
