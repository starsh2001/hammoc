import { describe, it, expect } from 'vitest';
import { BoundedRing } from '../boundedRing.js';

// Story 38.5 (Task 6c): session-lifetime-safe bounded ledger. Verifies the ring
// overwrites oldest-first at capacity, preserves insertion order, and stays O(cap).
describe('BoundedRing (Story 38.5)', () => {
  it('rejects a non-positive or non-integer capacity', () => {
    expect(() => new BoundedRing(0)).toThrow();
    expect(() => new BoundedRing(-1)).toThrow();
    expect(() => new BoundedRing(2.5)).toThrow();
  });

  it('accumulates in order below capacity', () => {
    const r = new BoundedRing<number>(3);
    expect(r.length).toBe(0);
    expect(r.last).toBeUndefined();
    r.push(1);
    r.push(2);
    expect(r.toArray()).toEqual([1, 2]);
    expect(r.length).toBe(2);
    expect(r.last).toBe(2);
    expect(r.capacity).toBe(3);
  });

  it('overwrites the oldest entry once full (FIFO), keeping insertion order', () => {
    const r = new BoundedRing<number>(3);
    r.push(1);
    r.push(2);
    r.push(3);
    expect(r.toArray()).toEqual([1, 2, 3]);
    r.push(4); // evicts 1
    expect(r.toArray()).toEqual([2, 3, 4]);
    expect(r.length).toBe(3);
    expect(r.last).toBe(4);
    r.push(5); // evicts 2
    r.push(6); // evicts 3
    expect(r.toArray()).toEqual([4, 5, 6]);
  });

  it('stays bounded across far more pushes than capacity', () => {
    const r = new BoundedRing<number>(5);
    for (let i = 0; i < 1000; i++) r.push(i);
    expect(r.length).toBe(5);
    expect(r.toArray()).toEqual([995, 996, 997, 998, 999]);
    expect(r.last).toBe(999);
  });

  it('returns a defensive copy from toArray (no aliasing into the ring)', () => {
    const r = new BoundedRing<number>(2);
    r.push(10);
    r.push(20);
    const snap = r.toArray();
    snap[0] = 999;
    expect(r.toArray()).toEqual([10, 20]);
  });

  it('clear() empties the ring', () => {
    const r = new BoundedRing<number>(3);
    r.push(1);
    r.push(2);
    r.clear();
    expect(r.length).toBe(0);
    expect(r.last).toBeUndefined();
    expect(r.toArray()).toEqual([]);
    r.push(7);
    expect(r.toArray()).toEqual([7]);
  });

  it('supports capacity 1 (each push replaces the sole entry)', () => {
    const r = new BoundedRing<string>(1);
    r.push('a');
    expect(r.toArray()).toEqual(['a']);
    r.push('b');
    expect(r.toArray()).toEqual(['b']);
    expect(r.last).toBe('b');
    expect(r.length).toBe(1);
  });
});
