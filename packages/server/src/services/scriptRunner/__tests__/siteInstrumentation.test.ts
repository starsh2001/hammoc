/**
 * Execution-site instrumentation (2026-10 hub progress view): the rewritten
 * source behaves exactly like the original, keeps its line numbers, and
 * reports statements and loop iterations to the tracker.
 */
import { describe, expect, it } from 'vitest';
import { instrumentScript, SITE_TRACKER_PARAM } from '../siteInstrumentation.js';

interface Frame { line: number; kind: number; count: number; total: number; cur: number; bound: number }

/** A Node-side twin of the isolate tracker, single path. */
function makeTracker() {
  const frames: Frame[] = [];
  const snapshots: Array<{ line: number; loops: Array<{ line: number; count: number; total?: number }> }> = [];
  let line = 0;
  const tracker = {
    at: (l: number) => { line = l; },
    enter: (l: number, kind: number) => { const f = { line: l, kind, count: 0, total: -1, cur: 0, bound: 0 }; frames.push(f); return f; },
    exit: (f: Frame) => { frames.splice(frames.lastIndexOf(f), 1); },
    tick: (f: Frame) => {
      f.count++;
      if (f.kind && Number.isInteger(f.cur) && Number.isInteger(f.bound)) {
        f.total = f.count - 1 + Math.max(0, f.bound - f.cur + (f.kind === 2 ? 1 : 0));
      }
    },
    of: (f: Frame, it: unknown) => { if (Array.isArray(it)) f.total = it.length; return it; },
    bound: (f: Frame, cur: number, b: number) => { f.cur = cur; f.bound = b; return b; },
  };
  const snap = () =>
    snapshots.push({
      line,
      loops: frames.filter((f) => f.count > 0).map((f) => (f.total >= 0 ? { line: f.line, count: f.count, total: f.total } : { line: f.line, count: f.count })),
    });
  return { tracker, snapshots, snap, frames };
}

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

async function run(source: string, instrumented = true) {
  const t = makeTracker();
  const body = instrumented ? instrumentScript(source) : source;
  const fn = new AsyncFunction('snap', SITE_TRACKER_PARAM, body);
  const value = await fn(t.snap, t.tracker);
  return { value, ...t };
}

describe('instrumentScript', () => {
  it('keeps every line where it was', () => {
    const src = 'const a = 1;\nfor (let i = 0; i < 3; i++) {\n  snap();\n}\nwhile (false) x();\nreturn a;';
    const out = instrumentScript(src);
    expect(out.split('\n').length).toBe(src.split('\n').length);
    expect(out).not.toBe(src);
  });

  it('returns an unparseable source unchanged', () => {
    expect(instrumentScript('for (;;')).toBe('for (;;');
  });

  it('reports nested loop iterations with totals, outermost first, on the calling line', async () => {
    const src = [
      'const prompts = ["a", "b", "c"];', // 1
      'for (let i = 1; i <= 2; i++) {', // 2
      '  for (const p of prompts) {', // 3
      '    snap();', // 4
      '  }', // 5
      '}', // 6
      'snap();', // 7
    ].join('\n');
    const { snapshots, frames } = await run(src);
    expect(snapshots).toHaveLength(7);
    expect(snapshots[4]).toEqual({ line: 4, loops: [{ line: 2, count: 2, total: 2 }, { line: 3, count: 2, total: 3 }] });
    expect(snapshots[6]).toEqual({ line: 7, loops: [] });
    expect(frames).toHaveLength(0);
  });

  it('counts while / do-while / for-in / non-block bodies; a bound that changes updates the total', async () => {
    const src = [
      'let n = 0;', // 1
      'while (n < 2) { n++; snap(); }', // 2
      'do snap(); while (false);', // 3
      'for (const k in { x: 1, y: 2 }) snap();', // 4
      'let max = 5;', // 5
      'for (let i = 0; i < max; i += 1) { if (i === 1) max = 3; snap(); }', // 6
    ].join('\n');
    const { snapshots } = await run(src);
    expect(snapshots.map((s) => s.loops[0])).toEqual([
      { line: 2, count: 1 }, { line: 2, count: 2 },
      { line: 3, count: 1 },
      { line: 4, count: 1 }, { line: 4, count: 2 },
      // The bound is read by the test: the drop to 3 shows from the next iteration.
      { line: 6, count: 1, total: 5 }, { line: 6, count: 2, total: 5 }, { line: 6, count: 3, total: 3 },
    ]);
  });

  it('labels, break, continue, return and throw leave the loop frame and behave as before', async () => {
    const src = [
      'const seen = [];',
      'outer: for (let i = 0; i < 3; i++) {',
      '  inner: for (let j = 0; j < 3; j++) {',
      '    if (j === 1) continue outer;',
      '    if (i === 2) break outer;',
      '    seen.push(i + ":" + j);',
      '  }',
      '}',
      'function f() { for (const x of [1, 2]) { if (x === 2) return x; } }',
      'seen.push(f());',
      'try { for (;;) throw new Error("boom"); } catch (e) { seen.push(e.message); }',
      'switch (seen.length) { case 4: for (const c of "ab") seen.push(c); }',
      'return seen;',
    ].join('\n');
    const plain = await run(src, false);
    const instrumented = await run(src);
    expect(instrumented.value).toEqual(plain.value);
    expect(instrumented.value).toEqual(['0:0', '1:0', 2, 'boom', 'a', 'b']);
    expect(instrumented.frames).toHaveLength(0);
  });

  it('a parenthesized comma expression as the for-of iterable still iterates its LAST operand', async () => {
    const src = 'const items = [1, 2, 3];\nlet calls = 0;\nconst out = [];\nfor (const x of (calls++, items)) out.push(x);\nreturn [calls, out];';
    const plain = await run(src, false);
    const instrumented = await run(src);
    expect(instrumented.value).toEqual(plain.value);
    expect(instrumented.value).toEqual([1, [1, 2, 3]]);
  });

  it('awaits inside loops and directives at the top stay intact', async () => {
    const src = '"use strict";\nlet out = 0;\nfor await (const v of [Promise.resolve(1), 2]) { out += await v; snap(); }\nreturn out;';
    const { value, snapshots } = await run(src);
    expect(value).toBe(3);
    expect(snapshots[1]).toEqual({ line: 3, loops: [{ line: 3, count: 2, total: 2 }] });
  });

  it('RU-14.2 v2 #5 — a counted loop reads a getter bound once per test, as written', async () => {
    const src = [
      'let reads = 0;',
      'const cursor = { n: 3, get remaining() { reads++; return this.n--; } };',
      'let count = 0;',
      'for (let i = 0; i < cursor.remaining; i++) { count++; snap(); }',
      'return { n: cursor.n, count, reads };',
    ].join('\n');
    const plain = await run(src, false);
    const instrumented = await run(src);
    // Pre-fix the test read the bound twice per iteration — the getter ran
    // twice and the loop lost an iteration ({ n: -1, count: 1, reads: 4 }).
    expect(plain.value).toEqual({ n: 0, count: 2, reads: 3 });
    expect(instrumented.value).toEqual(plain.value);
    expect(instrumented.snapshots[0].loops).toEqual([{ line: 4, count: 1, total: 3 }]);
  });

  it('a multi-line statement reports its whole range; a compound one its head line', () => {
    const out = instrumentScript('await f(\n  1,\n);\nif (x) {\n  g();\n}');
    expect(out).toContain(`${SITE_TRACKER_PARAM}.at(1,3);`);
    expect(out).toContain(`${SITE_TRACKER_PARAM}.at(4,4);`);
    expect(out).toContain(`${SITE_TRACKER_PARAM}.at(5,5);`);
  });
});
