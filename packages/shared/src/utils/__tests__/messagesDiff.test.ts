import { describe, it, expect } from 'vitest';
import type { HistoryMessage } from '../../types/history.js';
import {
  applyMessagesDiff,
  computeMessagesDiff,
  messagesEqual,
  wireEqual,
} from '../messagesDiff.js';

function msg(id: string, content = `c-${id}`, extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return { id, type: 'assistant', content, timestamp: '2026-10-03T00:00:00.000Z', ...extra };
}

/** Deep clone — what a JSON round trip (the wire) hands the other side. */
function wire<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** apply(prev, compute(prev, next)) must equal next, and the inputs must stay untouched. */
function roundTrip(prev: HistoryMessage[], next: HistoryMessage[]) {
  const prevSnapshot = wire(prev);
  const nextSnapshot = wire(next);
  const splice = computeMessagesDiff(prev, next);
  // The client sees the base it received earlier and the splice over the wire.
  const applied = applyMessagesDiff(wire(prev), wire(splice));
  expect(applied).toEqual(nextSnapshot);
  expect(prev).toEqual(prevSnapshot);
  expect(next).toEqual(nextSnapshot);
  return splice;
}

describe('wireEqual / messagesEqual', () => {
  it('treats an undefined-valued key as missing and ignores key order', () => {
    expect(wireEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(wireEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(wireEqual({ a: 1 }, { a: 1, b: null })).toBe(false);
  });

  it('compares nested arrays and objects deeply', () => {
    expect(wireEqual({ x: [1, { y: 'z' }] }, { x: [1, { y: 'z' }] })).toBe(true);
    expect(wireEqual({ x: [1, { y: 'z' }] }, { x: [1, { y: 'w' }] })).toBe(false);
    expect(wireEqual([1, 2], [1, 2, 3])).toBe(false);
    expect(wireEqual([], {})).toBe(false);
  });

  it('flags a same-id message whose content changed (the full-replace defect)', () => {
    const before = msg('t1', '', { type: 'tool_use', toolName: 'Bash' });
    const after = { ...before, toolResult: { success: true, output: 'done' } };
    expect(messagesEqual(before, after)).toBe(false);
    expect(messagesEqual(before, wire(before))).toBe(true);
  });
});

describe('computeMessagesDiff / applyMessagesDiff', () => {
  const base = ['a', 'b', 'c', 'd'].map((id) => msg(id));

  it('append', () => {
    const s = roundTrip(base, [...base, msg('e'), msg('f')]);
    expect(s).toMatchObject({ start: 4, deleteCount: 0 });
    expect(s.insert.map((m) => m.id)).toEqual(['e', 'f']);
  });

  it('tail replacement', () => {
    const s = roundTrip(base, [...base.slice(0, 3), msg('d', 'changed'), msg('e')]);
    expect(s).toMatchObject({ start: 3, deleteCount: 1 });
  });

  it('middle insertion', () => {
    const s = roundTrip(base, [base[0], base[1], msg('x'), base[2], base[3]]);
    expect(s).toMatchObject({ start: 2, deleteCount: 0 });
    expect(s.insert.map((m) => m.id)).toEqual(['x']);
  });

  it('middle deletion', () => {
    const s = roundTrip(base, [base[0], base[3]]);
    expect(s).toMatchObject({ start: 1, deleteCount: 2, insert: [] });
  });

  it('content-only change keeps the id but is sent', () => {
    const s = roundTrip(base, [base[0], { ...base[1], toolResult: { success: true, output: 'late' } }, base[2], base[3]]);
    expect(s).toMatchObject({ start: 1, deleteCount: 1 });
    expect(s.insert[0].toolResult?.output).toBe('late');
  });

  it('reorder', () => {
    roundTrip(base, [base[0], base[2], base[1], base[3]]);
  });

  it('empty in both directions', () => {
    roundTrip([], base);
    roundTrip(base, []);
    expect(roundTrip([], [])).toEqual({ start: 0, deleteCount: 0, insert: [] });
  });

  it('no change → an empty splice', () => {
    expect(roundTrip(base, wire(base))).toEqual({ start: 4, deleteCount: 0, insert: [] });
  });

  it('repeated messages: head and tail never overlap', () => {
    const r = msg('r', 'same');
    roundTrip([r, r, r], [r, r, r, r]);
    roundTrip([r, r, r, r], [r, r]);
    roundTrip([r, msg('x'), r], [r, r]);
    roundTrip([r, r], [r, msg('x'), r]);
  });

  it('keeps untouched base elements by reference (render stability)', () => {
    const next = [...base, msg('e')];
    const applied = applyMessagesDiff(base, computeMessagesDiff(base, next));
    expect(applied[0]).toBe(base[0]);
    expect(applied[3]).toBe(base[3]);
  });

  it('property: random mutations round-trip (seeded, 500 runs)', () => {
    let seed = 0x57_2;
    const rand = () => {
      // xorshift32 — deterministic so a failure is reproducible
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>> 0) / 0x1_0000_0000;
    };
    const pick = (n: number) => Math.floor(rand() * n);
    // Small id/content alphabet so repeats and accidental equalities are common.
    const randomMsg = () => msg(`m${pick(4)}`, `v${pick(3)}`, rand() < 0.3 ? { toolDuration: pick(2) } : {});

    for (let run = 0; run < 500; run++) {
      const prev = Array.from({ length: pick(8) }, randomMsg);
      const next = wire(prev);
      const ops = pick(4);
      for (let k = 0; k < ops; k++) {
        const op = pick(5);
        if (op === 0) next.splice(pick(next.length + 1), 0, randomMsg());
        else if (op === 1 && next.length) next.splice(pick(next.length), 1);
        else if (op === 2 && next.length) next[pick(next.length)].content = `v${pick(3)}`;
        else if (op === 3 && next.length > 1) {
          const i = pick(next.length);
          const j = pick(next.length);
          [next[i], next[j]] = [next[j], next[i]];
        } else next.push(randomMsg());
      }
      roundTrip(prev, next);
    }
  });
});
