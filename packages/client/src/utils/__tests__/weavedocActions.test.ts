/**
 * weavedocActions Tests
 * [Source: ISSUE-131]
 *
 * These prompts are a CONTRACT with the WeaveDoc skills, and a broken one fails
 * silently: the session opens, the skill runs, and it does something other than
 * what the reader clicked. So the assertions are about the strings the skill
 * matches on — which skill is invoked, the ruling vocabulary spelled its way,
 * and the identifier that says which item was meant.
 */

import { describe, it, expect } from 'vitest';

import {
  WEAVEDOC_CANDIDATE_RULINGS,
  WEAVEDOC_CONFLICT_RULINGS,
  WEAVEDOC_ENTRY_RULINGS,
  conflictRulingPrompt,
  deltaConfirmPrompt,
  flattenForPrompt,
  gapDispositionPrompt,
  humanQueueRulingPrompt,
  legacyReattestPrompt,
  questionAnswerPrompt,
  weavedocHumanQueueFile,
} from '../weavedocActions';

describe('weavedocActions', () => {
  describe('the ruling set', () => {
    it('splits into candidate-scoped and entry-scoped without losing or duplicating one', () => {
      // Five is the number weavedoc-map accepts. A reader shown four would read
      // the missing one as unavailable.
      expect(WEAVEDOC_CONFLICT_RULINGS).toHaveLength(5);
      expect([...WEAVEDOC_CANDIDATE_RULINGS, ...WEAVEDOC_ENTRY_RULINGS].sort()).toEqual(
        [...WEAVEDOC_CONFLICT_RULINGS].sort(),
      );
    });

    it.each([
      ['keep', '현재값 유지 (keep the current value)'],
      ['adopt', '새값 채택 (adopt a candidate)'],
      ['sameFact', '같은 사실 (same fact)'],
      ['split', '분리·병합 (split by the hidden axis)'],
      ['rejectAll', '전부 기각 (reject all)'],
    ] as const)('spells %s exactly as the skill spells it', (ruling, phrase) => {
      expect(conflictRulingPrompt({ conflictId: 'c001', ruling })).toContain(phrase);
    });
  });

  describe('conflict rulings', () => {
    it('names the entry and routes to map, which is where step 5 lives', () => {
      const prompt = conflictRulingPrompt({ conflictId: 'c007', ruling: 'keep' });

      expect(prompt.startsWith('weavedoc map: ')).toBe(true);
      expect(prompt).toContain('c007');
    });

    it('carries the winning material on the two rulings that need one', () => {
      const candidate = { source: 'm034', claim: '데뷔는 2019년' };
      expect(
        conflictRulingPrompt({ conflictId: 'c007', ruling: 'adopt', candidate }),
      ).toContain('adopting the candidate sourced from m034');
      expect(
        conflictRulingPrompt({ conflictId: 'c007', ruling: 'sameFact', candidate }),
      ).toContain('same fact');
    });

    it('tells apart two candidates from the same material (RU-04.2.2 v2 #6)', () => {
      const june = conflictRulingPrompt({
        conflictId: 'c009',
        ruling: 'adopt',
        candidate: { source: 'm001', claim: '출시는 6월', location: '§1' },
      });
      const july = conflictRulingPrompt({
        conflictId: 'c009',
        ruling: 'adopt',
        candidate: { source: 'm001', claim: '출시는 7월', location: '§4' },
      });

      expect(june).toContain('출시는 6월');
      expect(june).toContain('§1');
      expect(july).toContain('출시는 7월');
      expect(june).not.toEqual(july);
    });

    it('leaves the entry-scoped rulings unqualified by any candidate', () => {
      for (const ruling of WEAVEDOC_ENTRY_RULINGS) {
        expect(conflictRulingPrompt({ conflictId: 'c007', ruling })).not.toContain('candidate sourced');
      }
    });
  });

  describe('the other four axes', () => {
    it('routes the human queue to verify, naming verify.md for untagged entries', () => {
      const entry = { text: '[open] [user-only] 세하 나이' };
      const prompt = humanQueueRulingPrompt(entry.text, weavedocHumanQueueFile(entry, 'truths'));

      expect(prompt.startsWith('weavedoc verify: ')).toBe(true);
      expect(prompt).toContain('from truths/verify.md');
      expect(prompt).toContain('[open] [user-only] 세하 나이');
    });

    it("names the configured truths directory's verify.md, not the default (RU-04.2.2 v2 #9)", () => {
      expect(weavedocHumanQueueFile({}, 'facts')).toBe('facts/verify.md');
      expect(weavedocHumanQueueFile({ file: 'documents/d/review.md' }, 'facts')).toBe('documents/d/review.md');
      expect(humanQueueRulingPrompt('[open] x', weavedocHumanQueueFile({}, 'facts'))).toContain('from facts/verify.md');
    });

    it('names a document-review entry by its OWN source file (upstream hqFiles span)', () => {
      const prompt = humanQueueRulingPrompt(
        '[open] [user-only] 문서 리뷰 escalation',
        'documents/doc-a/review.md',
      );

      expect(prompt).toContain('from documents/doc-a/review.md');
      expect(prompt).not.toContain('truths/verify.md');
    });

    it('distinguishes the two delta confirmations', () => {
      expect(deltaConfirmPrompt('blanket')).toContain('Render every block');
      expect(deltaConfirmPrompt('itemized')).toContain('one block at a time');
      expect(deltaConfirmPrompt('blanket')).not.toEqual(deltaConfirmPrompt('itemized'));
    });

    it('routes an answer to gather, because an answer is evidence', () => {
      // questions.md is not where the answer goes: it enters the mine as a
      // user-answer material, which is gather's job, not a prose edit.
      const prompt = questionAnswerPrompt('[open] 데뷔 시점은?', '2019년 11월');

      expect(prompt.startsWith('weavedoc gather: ')).toBe(true);
      expect(prompt).toContain('[open] 데뷔 시점은?');
      expect(prompt).toContain('2019년 11월');
    });

    it('carries the answer whole — every line break, no 600-char cut (RU-04.2.2 v2 #4)', () => {
      // The answer exists nowhere but this prompt; the skill cannot re-read it.
      const answer = `첫 문단\n\n둘째 문단  두 칸 공백\n${'가'.repeat(700)}끝`;
      const prompt = questionAnswerPrompt('[open] 질문', answer);

      expect(prompt).toContain(JSON.stringify(answer));
      expect(prompt).not.toContain('…');
      expect(prompt).not.toContain('\n');
    });

    it('keeps fill and accept distinguishable and both on gaps', () => {
      const fill = gapDispositionPrompt('[declared] 연표 미확정', 'fill');
      const accept = gapDispositionPrompt('[declared] 연표 미확정', 'accept');

      expect(fill.startsWith('weavedoc gaps: ')).toBe(true);
      expect(accept.startsWith('weavedoc gaps: ')).toBe(true);
      expect(fill).toContain('Fill this open gap');
      expect(accept).toContain('Accept this open gap');
    });

    it('routes the legacy re-attest to verify with its two guard rules spelled out', () => {
      const prompt = legacyReattestPrompt();

      expect(prompt.startsWith('weavedoc verify: ')).toBe(true);
      expect(prompt).toContain('legacy-unbound');
      // The two rules a cold-started session would most plausibly skip: risk
      // priority (never a wholesale sweep) and attest (the digest binding —
      // the frontmatter flag alone is the v1 signal that caused this state).
      expect(prompt).toContain('never wholesale');
      expect(prompt).toContain('attest');
      // No frozen id list: scope computes the owed set from disk.
      expect(prompt).not.toMatch(/\bm\d{3}\b/);
    });
  });

  describe('flattenForPrompt', () => {
    it('folds a multi-line entry onto one line', () => {
      // A `/skill` command takes the REST OF THE LINE as its argument, so a
      // folded quote would split the message from the command that carries it.
      expect(flattenForPrompt('첫 줄\n  들여쓴 둘째 줄')).toBe('첫 줄 들여쓴 둘째 줄');
    });

    it('bounds a long one and marks that it was cut', () => {
      const long = 'x'.repeat(500);
      const out = flattenForPrompt(long, 240);

      expect(out).toHaveLength(241);
      expect(out.endsWith('…')).toBe(true);
    });

    it('leaves a short line untouched', () => {
      expect(flattenForPrompt('짧은 항목')).toBe('짧은 항목');
    });
  });

  it('sends every prompt as a single line', () => {
    // The one property that holds for all of them, asserted in one place so a
    // new action cannot quietly break it.
    const prompts = [
      conflictRulingPrompt({ conflictId: 'c001', ruling: 'split' }),
      humanQueueRulingPrompt('첫 줄\n둘째 줄', 'truths/verify.md'),
      deltaConfirmPrompt('blanket'),
      deltaConfirmPrompt('itemized'),
      questionAnswerPrompt('질문\n계속', '답변\n계속'),
      gapDispositionPrompt('갭\n계속', 'fill'),
      legacyReattestPrompt(),
    ];

    for (const prompt of prompts) {
      expect(prompt).not.toContain('\n');
    }
  });
});
