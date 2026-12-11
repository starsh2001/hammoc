/**
 * Story 52.1 AC7 — 행 번호 비식별자 실측.
 *
 * A comment/whitespace-ONLY edit changes every call's source line number but
 * no call's (path, seq, content) — so a resume after such an edit must keep
 * the ENTIRE cache (zero engine calls). This resolves the contract's
 * non-verified "행 번호 비식별자 원칙" row with a measurement.
 */
import { describe, expect, it } from 'vitest';
import { MockScriptEngine } from '../mockEngine.js';
import { makeRunner, useTempHammocHome } from './testUtils.js';

useTempHammocHome();

const BASE = `
  const s = await api.session();
  const a = await s.prompt('A');
  const b = await s.prompt('B');
  const [x, y] = await api.parallel([
    async () => { const t = await api.session(); return await t.prompt('X'); },
    async () => { const t = await api.session(); return await t.prompt('Y'); },
  ]);
  const c = await s.prompt('C:' + x + '|' + y);
  return [a, b, c];
`;

// Same calls, every line shifted: leading comment block, inline comments,
// blank lines, re-indentation, trailing whitespace.
const COMMENT_WHITESPACE_EDITED = `
  /* Story 52.1 AC7 — comment/whitespace-only edit.
     Every prompt below sits on a DIFFERENT line than in the base script. */

  const s = await api.session();   // trunk session

  const a = await s.prompt('A'); // first call


      const b = await s.prompt('B');    // indentation changed

  // parallel block gains comments and blank lines
  const [x, y] = await api.parallel([

    async () => { const t = await api.session(); return await t.prompt('X'); }, // branch 0

    async () => { const t = await api.session(); return await t.prompt('Y'); }, // branch 1

  ]);

  const c = await s.prompt('C:' + x + '|' + y);
  return [a, b, c];
`;

describe('AC7 — 주석·공백만 고친 편집 후 재개', () => {
  it('keeps the whole cache: every call replays, zero engine calls', { timeout: 60_000 }, async () => {
    const engine1 = new MockScriptEngine();
    const first = makeRunner('ac7-lines', engine1, { pauseAfterCompletedCalls: 5 });
    const out1 = await first.runner.start(BASE);
    expect(out1.status).toBe('paused'); // all five calls completed, return parked
    expect(engine1.callCount).toBe(5);

    // Restart with the comment/whitespace-only edited source.
    const engine2 = new MockScriptEngine();
    const second = makeRunner('ac7-lines', engine2);
    const out2 = await second.runner.resume(COMMENT_WHITESPACE_EDITED);
    expect(out2.status).toBe('completed');
    expect(engine2.callCount).toBe(0); // line numbers are NOT identity
    expect(second.runner.callOutcomes.every((o) => o.outcome === 'cache')).toBe(true);
    expect(second.runner.callOutcomes).toHaveLength(5);
    expect(second.runner.events.some((e) => e.startsWith('path-diverged'))).toBe(false);

    // The replay returns the recorded values (same subsequent choices).
    const completedC = first.store
      .load()
      .filter((r) => r.type === 'completed' && r.path === 'main' && r.seq === 2)
      .pop();
    const value = out2.status === 'completed' ? (out2.value as string[]) : [];
    expect(value[2]).toBe(completedC?.type === 'completed' ? completedC.response : undefined);
  });
});
