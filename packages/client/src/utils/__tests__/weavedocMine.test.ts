/**
 * weavedocMine Tests
 * [Source: Story 45.3 - Task 1.3]
 *
 * Pure derivations, so no DOM: filtering, lens definitions, highlight splitting,
 * badge contract order and the source palette. The definitions that are easy
 * to get quietly wrong get their own cases — a category lens reading the
 * runtime's category verbatim (an unjudged card is in none) and the conflict
 * lens honouring only the ids it was handed.
 */

import { describe, it, expect } from 'vitest';
import type { WeavedocTruth } from '@hammoc/shared';

import {
  WEAVEDOC_LENSES,
  filterWeavedocTruths,
  highlightSegments,
  isCategoryLens,
  sourceColor,
  truthBadges,
  truthMatchesLens,
  type WeavedocMineFilters,
} from '../weavedocMine';
import { makeWeavedocJudgment, makeWeavedocMaterial, makeWeavedocTruth } from '../../test-utils/weavedocFixtures';

const NO_CONFLICTS = new Set<string>();

function filters(partial: Partial<WeavedocMineFilters> = {}): WeavedocMineFilters {
  return { source: null, tags: new Set(), lens: 'all', query: '', ...partial };
}

function ids(truths: WeavedocTruth[]): string[] {
  return truths.map((t) => t.id);
}

describe('weavedocMine · lenses', () => {
  it('exposes the lenses in chip order — every runtime category between full-text and conflict', () => {
    expect(WEAVEDOC_LENSES).toEqual([
      'all', 'fullText',
      'eligible', 'pending', 'review', 'unknown', 'inflight', 'blocked', 'uncurated', 'unverified',
      'conflict',
    ]);
    expect(WEAVEDOC_LENSES.filter(isCategoryLens)).toHaveLength(8);
  });

  it('matches fullText on the display heuristic flag', () => {
    expect(truthMatchesLens(makeWeavedocTruth('t1', { fullText: true }), 'fullText', NO_CONFLICTS)).toBe(true);
    expect(truthMatchesLens(makeWeavedocTruth('t2'), 'fullText', NO_CONFLICTS)).toBe(false);
  });

  it("matches a category lens on the runtime's category verbatim", () => {
    const usable = makeWeavedocTruth('t1');
    const review = makeWeavedocTruth('t2', { judgment: makeWeavedocJudgment({ category: 'review' }) });

    expect(truthMatchesLens(usable, 'eligible', NO_CONFLICTS)).toBe(true);
    expect(truthMatchesLens(review, 'eligible', NO_CONFLICTS)).toBe(false);
    expect(truthMatchesLens(review, 'review', NO_CONFLICTS)).toBe(true);
    expect(truthMatchesLens(usable, 'review', NO_CONFLICTS)).toBe(false);
  });

  it('puts a card the runtime did not judge in no category lens — absent is never eligible', () => {
    const unjudged = makeWeavedocTruth('t1', { judgment: undefined });

    for (const lens of WEAVEDOC_LENSES.filter(isCategoryLens)) {
      expect(truthMatchesLens(unjudged, lens, NO_CONFLICTS)).toBe(false);
    }
    expect(truthMatchesLens(unjudged, 'all', NO_CONFLICTS)).toBe(true);
  });

  it('matches conflict only against the id set it was handed', () => {
    const involved = new Set(['t2']);

    expect(truthMatchesLens(makeWeavedocTruth('t2'), 'conflict', involved)).toBe(true);
    expect(truthMatchesLens(makeWeavedocTruth('t1'), 'conflict', involved)).toBe(false);
    // An empty set matches nothing — the caller, not this function, decides
    // whether that emptiness means "none" or "unknown".
    expect(truthMatchesLens(makeWeavedocTruth('t2'), 'conflict', NO_CONFLICTS)).toBe(false);
  });

  it('matches everything under the all lens', () => {
    expect(truthMatchesLens(makeWeavedocTruth('t1'), 'all', NO_CONFLICTS)).toBe(true);
  });
});

describe('weavedocMine · filterWeavedocTruths', () => {
  const truths = [
    makeWeavedocTruth('t1', { source: 'm001', tags: ['음악', '가사'], claim: '야시장 가사 전문' }),
    makeWeavedocTruth('t2', { source: 'm002', tags: ['음악'], claim: 'SUNO 원칙', asOf: '2026-03', assumptions: ['정책 불변'] }),
    makeWeavedocTruth('t3', { source: 'm001', tags: ['세하'], claim: '캐릭터', fullText: true }),
    makeWeavedocTruth('t4', { tags: [], claim: '출처 없는 카드' }),
  ];

  it('returns everything with no filters active', () => {
    expect(ids(filterWeavedocTruths(truths, filters(), NO_CONFLICTS))).toEqual([
      't1',
      't2',
      't3',
      't4',
    ]);
  });

  it('narrows to a single source', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ source: 'm001' }), NO_CONFLICTS))).toEqual([
      't1',
      't3',
    ]);
  });

  it('ORs within the tag axis', () => {
    // Tags are N:N — an AND across two chips would empty the list on nearly
    // every real mine.
    const two = filterWeavedocTruths(truths, filters({ tags: new Set(['가사', '세하']) }), NO_CONFLICTS);

    expect(ids(two)).toEqual(['t1', 't3']);
  });

  it('ANDs across axes', () => {
    const sliced = filterWeavedocTruths(
      truths,
      filters({ source: 'm001', tags: new Set(['음악']), lens: 'all', query: '야시장' }),
      NO_CONFLICTS,
    );

    expect(ids(sliced)).toEqual(['t1']);
  });

  it('searches the id and the meaning fields: claim, as_of, assumptions', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ query: 't3' }), NO_CONFLICTS))).toEqual(['t3']);
    expect(ids(filterWeavedocTruths(truths, filters({ query: 'SUNO' }), NO_CONFLICTS))).toEqual(['t2']);
    expect(ids(filterWeavedocTruths(truths, filters({ query: '2026-03' }), NO_CONFLICTS))).toEqual(['t2']);
    expect(ids(filterWeavedocTruths(truths, filters({ query: '정책 불변' }), NO_CONFLICTS))).toEqual(['t2']);
  });

  it('searches a non-stated provenance word, never "stated"', () => {
    const cards = [makeWeavedocTruth('t1', { provenance: 'derived' }), makeWeavedocTruth('t2')];

    expect(ids(filterWeavedocTruths(cards, filters({ query: 'derived' }), NO_CONFLICTS))).toEqual(['t1']);
    expect(ids(filterWeavedocTruths(cards, filters({ query: 'stated' }), NO_CONFLICTS))).toEqual([]);
  });

  it('ignores case and surrounding whitespace in the query', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ query: '  suno  ' }), NO_CONFLICTS))).toEqual([
      't2',
    ]);
  });

  it('searches the tag strings too — the row highlights them, so the hit is visible', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ query: '세하' }), NO_CONFLICTS))).toEqual(['t3']);
  });

  it('combines the lens with the other axes', () => {
    const sliced = filterWeavedocTruths(
      truths,
      filters({ source: 'm001', lens: 'fullText' }),
      NO_CONFLICTS,
    );

    expect(ids(sliced)).toEqual(['t3']);
  });
});

describe('weavedocMine · highlightSegments', () => {
  it('returns one plain segment for an empty query', () => {
    expect(highlightSegments('hello', '')).toEqual([{ text: 'hello', match: false }]);
  });

  it('marks matches case-insensitively', () => {
    expect(highlightSegments('Hello hello', 'hello')).toEqual([
      { text: 'Hello', match: true },
      { text: ' ', match: false },
      { text: 'hello', match: true },
    ]);
  });

  it('treats regex metacharacters as literal text', () => {
    expect(highlightSegments('a.b axb', 'a.b')).toEqual([
      { text: 'a.b', match: true },
      { text: ' axb', match: false },
    ]);
  });

  it('keeps consecutive matches separate', () => {
    expect(highlightSegments('aaa', 'a')).toEqual([
      { text: 'a', match: true },
      { text: 'a', match: true },
      { text: 'a', match: true },
    ]);
  });

  it('reconstructs the original text exactly, newlines included', () => {
    // Hard constraint 4: the mine's text renders through this splitter, so
    // the split has to be lossless.
    const body = '  첫 줄\n\n  둘째 줄  ';
    const joined = highlightSegments(body, '줄')
      .map((s) => s.text)
      .join('');

    expect(joined).toBe(body);
  });

  it('yields a single plain segment when nothing matches', () => {
    expect(highlightSegments('hello', 'zzz')).toEqual([{ text: 'hello', match: false }]);
  });
});

describe('weavedocMine · truthBadges', () => {
  it('emits nothing for a plain stated card', () => {
    expect(truthBadges(makeWeavedocTruth('t1'))).toEqual([]);
  });

  it('emits every badge in contract order', () => {
    const truth = makeWeavedocTruth('t1', {
      asOf: '2026-08-01',
      provenance: 'adopted',
      fullText: true,
      source: 'm001',
    });
    const material = makeWeavedocMaterial('m001', { stage: 'plan', status: 'retracted' });

    expect(truthBadges(truth, material).map((b) => b.key)).toEqual([
      'asOf',
      'adopted',
      'planStage',
      'retractedSource',
      'fullText',
    ]);
  });

  it('carries the verbatim as_of value', () => {
    expect(truthBadges(makeWeavedocTruth('t1', { asOf: '2026-08-01' }))[0]).toEqual({
      key: 'asOf',
      value: '2026-08-01',
    });
  });

  it('distinguishes the three derived variants', () => {
    const derived = (assumptions?: string[]) =>
      truthBadges(makeWeavedocTruth('t1', { provenance: 'derived', ...(assumptions && { assumptions }) }))[0];

    expect(derived(['a', 'b'])).toEqual({ key: 'derived', variant: 'assumes', value: 'a, b' });
    expect(derived([])).toEqual({ key: 'derived', variant: 'none' });
    // Absent is NOT the empty list: the empty list positively declares "no
    // unstated assumptions", absence declares nothing at all.
    expect(derived()).toEqual({ key: 'derived', variant: 'undeclared' });
  });

  it('never emits both provenance badges', () => {
    const keys = truthBadges(makeWeavedocTruth('t1', { provenance: 'derived', assumptions: [] })).map(
      (b) => b.key,
    );

    expect(keys).toEqual(['derived']);
    expect(keys).not.toContain('adopted');
  });

  it('emits no provenance badge for stated or an out-of-enum value', () => {
    expect(truthBadges(makeWeavedocTruth('t1', { provenance: 'stated' }))).toEqual([]);
    expect(truthBadges(makeWeavedocTruth('t2', { provenance: 'hearsay' }))).toEqual([]);
  });

  it('omits the source-derived badges when the material was not joined', () => {
    // A dangling source is already reported through parseErrors; the row makes
    // no claim about it.
    const truth = makeWeavedocTruth('t1', { source: 'm999' });

    expect(truthBadges(truth)).toEqual([]);
  });

  it('emits the source badges independently of each other', () => {
    const truth = makeWeavedocTruth('t1', { source: 'm001' });

    expect(truthBadges(truth, makeWeavedocMaterial('m001', { stage: 'plan' })).map((b) => b.key)).toEqual(
      ['planStage'],
    );
    expect(
      truthBadges(truth, makeWeavedocMaterial('m001', { status: 'retracted' })).map((b) => b.key),
    ).toEqual(['retractedSource']);
  });
});

describe('weavedocMine · sourceColor', () => {
  it('is deterministic per id', () => {
    expect(sourceColor('m003')).toBe(sourceColor('m003'));
  });

  it('returns a hex colour, not a class name', () => {
    // Inline style only — a dynamically composed Tailwind class is purged out
    // of the production build.
    expect(sourceColor('m001')).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('separates neighbouring material ids', () => {
    expect(sourceColor('m001')).not.toBe(sourceColor('m002'));
  });

  it('still resolves an id carrying no digits', () => {
    expect(sourceColor('material-x')).toMatch(/^#[0-9a-f]{6}$/);
  });
});
