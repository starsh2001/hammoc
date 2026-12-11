/**
 * Story 54.5 — API definition conformance gate (AC1, SM Decision 1).
 *
 * The isolate bootstrap is a string runtime that cannot import the shared
 * HammocScript API definition, so the definition is not its generation source
 * — this gate binds them instead: a real ScriptRunner → product container →
 * isolate reports the `api` keys, the session-handle keys and the isolate
 * global's own names, and each must match the definition. A runtime change (a
 * member added or removed, a member changing shape, a name newly blocked)
 * turns this red and the definition follows.
 *
 * RU-14 13th pass (#5 #6 #7) hardened the gate on three axes:
 *  · #6 member SHAPE: `typeof` travels with the names, so a function↔property
 *    drift fails even when the name set is unchanged;
 *  · #5 unavailable names are swept BOTH ways: every callable global reports
 *    the coded error it throws (if any), and that map must equal the marked
 *    set — a name blocked without being marked fails too;
 *  · #7 globals are floor + tolerated version delta: the definition's floor
 *    list must all exist, and any extra must be a known newer-Node addition
 *    (HAMMOC_SCRIPT_VERSION_GLOBALS) — one static list cannot equal every
 *    supported Node's isolate, but an UNKNOWN extra still turns the gate red.
 *
 * capabilityEscape.test.ts stays the security ceiling ("no name outside the
 * list"); this gate is the equality the editor's lint and completion rely on.
 */
import { describe, expect, it } from 'vitest';
import {
  HAMMOC_SCRIPT_API_MEMBERS,
  HAMMOC_SCRIPT_GLOBALS,
  HAMMOC_SCRIPT_HANDLE_MEMBERS,
  HAMMOC_SCRIPT_VERSION_GLOBALS,
} from '@hammoc/shared';
import { MockScriptEngine } from '../mockEngine.js';
import { SessionOwnershipLedger } from '../sessionOwnership.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

async function run(src: string): Promise<unknown> {
  const { runner } = makeRunner(`conf-${Math.random().toString(36).slice(2, 8)}`, new MockScriptEngine(), {
    ownershipLedger: new SessionOwnershipLedger(),
  });
  const out = await runner.start(src);
  if (out.status !== 'completed') throw new Error(`script did not complete: ${JSON.stringify(out)}`);
  return out.value;
}

const sorted = (names: Iterable<string>) => [...names].sort();

describe('Story 54.5 — the shared API definition equals the isolate surface', () => {
  it('api keys, session-handle keys (names AND shapes) and isolate globals match the definition', { timeout: LONG }, async () => {
    const value = (await run(`
      const s = await api.session();
      const typesOf = (o) => { const t = {}; for (const k of Object.keys(o)) t[k] = typeof o[k]; return t; };
      return {
        api: typesOf(api),
        handle: typesOf(s),
        globals: Object.getOwnPropertyNames(globalThis),
      };`)) as { api: Record<string, string>; handle: Record<string, string>; globals: string[] };
    expect(sorted(Object.keys(value.api))).toEqual(sorted(HAMMOC_SCRIPT_API_MEMBERS.map((m) => m.name)));
    expect(sorted(Object.keys(value.handle))).toEqual(sorted(HAMMOC_SCRIPT_HANDLE_MEMBERS.map((m) => m.name)));
    // 13th pass #6: completion inserts and the reference panel renders the
    // definition's kind — a runtime member changing shape must fail here.
    for (const m of HAMMOC_SCRIPT_API_MEMBERS) {
      expect(value.api[m.name] === 'function', `api.${m.name} kind drift: defined ${m.kind}, observed typeof ${value.api[m.name]}`).toBe(m.kind === 'function');
    }
    for (const m of HAMMOC_SCRIPT_HANDLE_MEMBERS) {
      expect(value.handle[m.name] === 'function', `handle.${m.name} kind drift: defined ${m.kind}, observed typeof ${value.handle[m.name]}`).toBe(m.kind === 'function');
    }
    // 13th pass #7: floor ⊆ observed, and every extra is a known newer-Node
    // addition — anything else is unrecorded drift.
    const observed = new Set(value.globals);
    const missing = HAMMOC_SCRIPT_GLOBALS.filter((g) => !observed.has(g.name)).map((g) => g.name);
    expect(missing, 'floor globals absent from the isolate').toEqual([]);
    const floor = new Set(HAMMOC_SCRIPT_GLOBALS.map((g) => g.name));
    const version = new Set(HAMMOC_SCRIPT_VERSION_GLOBALS);
    const unknownExtras = value.globals.filter((n) => !floor.has(n) && !version.has(n));
    expect(unknownExtras, 'isolate globals neither in the floor list nor the version-delta list').toEqual([]);
  });

  it('the names throwing a defined error code are EXACTLY the ones marked unavailable', { timeout: LONG }, async () => {
    const marked = HAMMOC_SCRIPT_GLOBALS.filter((g) => g.unavailable !== undefined);
    expect(marked.length).toBeGreaterThan(0);
    // 13th pass #5: sweep every callable global, not just the marked ones — a
    // runtime newly blocking an unmarked name (lint keeps recommending it)
    // must fail the gate from the runtime side too.
    const value = (await run(`
      const out = {};
      for (const name of Object.getOwnPropertyNames(globalThis)) {
        const v = globalThis[name];
        if (typeof v !== 'function') continue;
        try { v('return 1'); }
        catch (e) { if (e && typeof e.code === 'string') out[name] = e.code; }
      }
      return out;`)) as Record<string, unknown>;
    expect(value).toEqual(Object.fromEntries(marked.map((g) => [g.name, g.unavailable])));
  });
});
