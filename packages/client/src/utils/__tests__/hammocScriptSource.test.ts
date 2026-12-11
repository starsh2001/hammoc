/**
 * Story 55.2: safe string embedding + the shared prompt-loop generator.
 *
 * The escape rule is exercised two ways: shape assertions on the literal, and
 * FUNCTIONAL runs of the generated source against a fake `api` (the generated
 * code is plain JS, so `new Function` both syntax-checks it and lets the loop
 * semantics — cap, sequential multi-prompt, NOTHING_TO_WORK early exit — be
 * observed instead of inferred).
 */

import { describe, it, expect } from 'vitest';
import {
  buildPromptLoopSource,
  escapeScriptTemplateText,
  scriptTemplateLiteral,
} from '../hammocScriptSource';

/** Run generated loop source against a fake api; returns the prompts sent. */
async function runGenerated(
  source: string,
  respond: (prompt: string, nth: number) => string,
): Promise<string[]> {
  const sent: string[] = [];
  const api = {
    session: async () => ({
      prompt: async (p: string) => {
        sent.push(p);
        return respond(p, sent.length);
      },
    }),
    log: () => {},
  };
  const fn = new Function('api', `return (async () => {\n${source}\n})();`) as (
    a: unknown,
  ) => Promise<unknown>;
  await fn(api);
  return sent;
}

describe('escapeScriptTemplateText / scriptTemplateLiteral', () => {
  it('escapes backslash, backtick and ${ (the ISSUE-143 rule)', () => {
    expect(escapeScriptTemplateText('a\\b')).toBe('a\\\\b');
    expect(escapeScriptTemplateText('a`b')).toBe('a\\`b');
    expect(escapeScriptTemplateText('a${x}b')).toBe('a\\${x}b');
  });

  it('round-trips hostile text through an actual template literal', () => {
    const hostile = 'code `tick` ${injected} back\\slash\n여러 줄\n한국어 프롬프트';
    const literal = scriptTemplateLiteral(hostile);
    const value = new Function(`return ${literal};`)() as string;
    expect(value).toBe(hostile);
  });
});

describe('buildPromptLoopSource', () => {
  it('interpolates the cap and mentions the call-budget relationship', () => {
    const src = buildPromptLoopSource(7, ['p']);
    expect(src).toContain('for (let i = 1; i <= 7; i++)');
    expect(src).toContain('TOTAL_CALL_BUDGET_EXCEEDED');
  });

  it('runs the cap out when no response carries the token', async () => {
    const sent = await runGenerated(buildPromptLoopSource(3, ['step']), () => 'still working');
    expect(sent).toEqual(['step', 'step', 'step']);
  });

  it('exits early on a NOTHING_TO_WORK substring (queue until semantics)', async () => {
    const sent = await runGenerated(
      buildPromptLoopSource(10, ['step']),
      (_p, nth) => (nth === 2 ? 'all done — NOTHING_TO_WORK' : 'working'),
    );
    expect(sent).toHaveLength(2);
  });

  it('translates a multi-prompt expansion into sequential prompts per iteration', async () => {
    const sent = await runGenerated(buildPromptLoopSource(2, ['first', 'second']), () => 'go on');
    expect(sent).toEqual(['first', 'second', 'first', 'second']);
  });

  it('stops mid-iteration when an early prompt already carries the token', async () => {
    const sent = await runGenerated(
      buildPromptLoopSource(5, ['first', 'second']),
      (p) => (p === 'first' ? 'NOTHING_TO_WORK' : 'never'),
    );
    expect(sent).toEqual(['first']);
  });

  it('delivers hostile prompt text verbatim to the session', async () => {
    const hostile = 'escape `me` ${now} \\ and\n줄바꿈';
    const sent = await runGenerated(buildPromptLoopSource(1, [hostile]), () => 'NOTHING_TO_WORK');
    expect(sent).toEqual([hostile]);
  });

  it('pins the session engine when the dashboard pick provides one; absent = plain session()', async () => {
    expect(buildPromptLoopSource(3, ['p'])).toContain('await api.session();');
    expect(buildPromptLoopSource(3, ['p'], 'claude')).toContain("await api.session({ engine: 'claude' });");
    const codexSrc = buildPromptLoopSource(3, ['p'], 'codex');
    expect(codexSrc).toContain("await api.session({ engine: 'codex' });");
    // The engine option must not break the generated loop — functional run.
    const opened: unknown[] = [];
    const api = {
      session: async (opts?: unknown) => {
        opened.push(opts);
        return { prompt: async () => 'NOTHING_TO_WORK' };
      },
      log: () => {},
    };
    const fn = new Function('api', `return (async () => {\n${codexSrc}\n})();`) as (a: unknown) => Promise<unknown>;
    await fn(api);
    expect(opened).toEqual([{ engine: 'codex' }]);
  });
});
