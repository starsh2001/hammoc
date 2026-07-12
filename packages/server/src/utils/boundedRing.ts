/**
 * Story 38.5 (Task 6c) — bounded ring buffer.
 *
 * A fixed-capacity FIFO ring: once full, each `push` overwrites the OLDEST entry
 * in O(1) with no array reallocation or `splice`. Replaces the linear-trim
 * ledgers (`Array.push` + `splice(0, overflow)`) that Story 38.1 used as a
 * minimal bounded-accumulation defense.
 *
 * Why a ring rather than push+trim: under turn-boundary process residency
 * (Story 38.5) a hook ledger lives for the WHOLE session, not one turn, so it can
 * receive unbounded Stop/Task events over hours. `splice(0, n)` is O(n) per
 * overflow and re-indexes the entire backing array on every push past capacity;
 * a ring is O(1) amortized and never grows past `capacity`. The completion cursor
 * in hookBridge tracks counts + the latest main Stop independently of this buffer,
 * so overwriting the oldest observation entries is judgment-safe.
 *
 * Pure and dependency-free so it is unit-testable without the (pre-red) websocket
 * harness (same discipline as stopStrategy.ts / runtimeParamStrategy.ts).
 */
export class BoundedRing<T> {
  private readonly buf: (T | undefined)[];
  private readonly cap: number;
  /** Number of live entries (≤ capacity). */
  private count = 0;
  /** Index where the NEXT push writes (also the oldest entry once full). */
  private head = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`BoundedRing capacity must be a positive integer, got ${capacity}`);
    }
    this.cap = capacity;
    this.buf = new Array<T | undefined>(capacity);
  }

  /** Append one entry, overwriting the oldest when at capacity. */
  push(value: T): void {
    this.buf[this.head] = value;
    this.head = (this.head + 1) % this.cap;
    if (this.count < this.cap) this.count++;
  }

  /** Live entry count (never exceeds capacity). */
  get length(): number {
    return this.count;
  }

  /** Configured capacity. */
  get capacity(): number {
    return this.cap;
  }

  /** Most recently pushed entry, or undefined when empty. */
  get last(): T | undefined {
    if (this.count === 0) return undefined;
    const idx = (this.head - 1 + this.cap) % this.cap;
    return this.buf[idx];
  }

  /**
   * Snapshot of live entries in insertion order (oldest → newest). Returns a
   * fresh array each call, so callers cannot mutate the ring through it.
   */
  toArray(): T[] {
    const out: T[] = new Array(this.count);
    // When not yet full, entries occupy [0, count) and head === count.
    // When full, the oldest lives at `head` and wraps around.
    const start = this.count < this.cap ? 0 : this.head;
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(start + i) % this.cap] as T;
    }
    return out;
  }

  /** Drop all entries. */
  clear(): void {
    this.buf.fill(undefined);
    this.count = 0;
    this.head = 0;
  }
}
