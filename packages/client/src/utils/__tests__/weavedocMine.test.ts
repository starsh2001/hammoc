/**
 * weavedocMine Tests
 * [Source: Story 45.3 - Task 1.3]
 *
 * Pure derivations, so no DOM: filtering, lens definitions, highlight splitting,
 * badge contract order and the source palette. The two definitions that are
 * easy to get quietly wrong get their own cases — `unverified` EXCLUDING
 * `legacy-unbound` (it has to be the same three-value set the offer card uses)
 * and the conflict lens honouring only the ids it was handed.
 */

import { describe, it, expect } from 'vitest';
import type { WeavedocTruth } from '@hammoc/shared';

import {
  WEAVEDOC_LENSES,
  filterWeavedocTruths,
  highlightSegments,
  sourceColor,
  truthBadges,
  truthMatchesBody,
  truthMatchesLens,
  type WeavedocMineFilters,
} from '../weavedocMine';
import { makeWeavedocMaterial, makeWeavedocTruth } from '../../test-utils/weavedocFixtures';

const NO_CONFLICTS = new Set<string>();

function filters(partial: Partial<WeavedocMineFilters> = {}): WeavedocMineFilters {
  return { source: null, tags: new Set(), lens: 'all', query: '', ...partial };
}

function ids(truths: WeavedocTruth[]): string[] {
  return truths.map((t) => t.id);
}

describe('weavedocMine · lenses', () => {
  it('exposes the five lenses in chip order', () => {
    expect(WEAVEDOC_LENSES).toEqual(['all', 'fullText', 'recheck', 'unverified', 'conflict']);
  });

  it('matches fullText on the display heuristic flag', () => {
    expect(truthMatchesLens(makeWeavedocTruth('t1', { fullText: true }), 'fullText', NO_CONFLICTS)).toBe(true);
    expect(truthMatchesLens(makeWeavedocTruth('t2'), 'fullText', NO_CONFLICTS)).toBe(false);
  });

  it('matches recheck on adopted and derived only', () => {
    const provenances = ['adopted', 'derived', 'stated', 'invented-value'];
    const matched = provenances.filter((provenance) =>
      truthMatchesLens(makeWeavedocTruth('t1', { provenance }), 'recheck', NO_CONFLICTS),
    );

    expect(matched).toEqual(['adopted', 'derived']);
  });

  it('treats stale, failed and unrecorded as unverified but exempts legacy-unbound', () => {
    // The same three-value set Story 45.2's verify offer uses. A fourth value
    // here would make the offer promise cards this lens cannot show.
    const verifications = ['stale', 'failed', 'unrecorded', 'verified', 'legacy-unbound'] as const;
    const matched = verifications.filter((verification) =>
      truthMatchesLens(makeWeavedocTruth('t1', { verification }), 'unverified', NO_CONFLICTS),
    );

    expect(matched).toEqual(['stale', 'failed', 'unrecorded']);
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
    makeWeavedocTruth('t2', { source: 'm002', tags: ['음악'], claim: 'SUNO 원칙', body: '본문 A' }),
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

  it('searches id, claim and body', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ query: 't3' }), NO_CONFLICTS))).toEqual(['t3']);
    expect(ids(filterWeavedocTruths(truths, filters({ query: 'SUNO' }), NO_CONFLICTS))).toEqual(['t2']);
    expect(ids(filterWeavedocTruths(truths, filters({ query: '본문 A' }), NO_CONFLICTS))).toEqual(['t2']);
  });

  it('ignores case and surrounding whitespace in the query', () => {
    expect(ids(filterWeavedocTruths(truths, filters({ query: '  suno  ' }), NO_CONFLICTS))).toEqual([
      't2',
    ]);
  });

  it('does not search the tag strings', () => {
    // Tags are filtered with chips; letting them match the free-text box would
    // return rows whose visible text never contains the query.
    expect(ids(filterWeavedocTruths(truths, filters({ query: '세하' }), NO_CONFLICTS))).toEqual([]);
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

describe('weavedocMine · truthMatchesBody', () => {
  const truth = makeWeavedocTruth('t1', { claim: '가사 전문', body: '첫 줄\n둘째 줄' });

  it('is false for an empty query', () => {
    expect(truthMatchesBody(truth, '   ')).toBe(false);
  });

  it('is true only when the body itself carries the query', () => {
    expect(truthMatchesBody(truth, '둘째')).toBe(true);
    // Present in the claim, absent from the body — no auto-expand.
    expect(truthMatchesBody(truth, '가사 전문')).toBe(false);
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
    // Hard constraint 4: the verbatim body renders through this splitter, so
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
      verification: 'verified',
      fullText: true,
      source: 'm001',
    });
    const material = makeWeavedocMaterial('m001', { stage: 'plan', status: 'retracted' });

    expect(truthBadges(truth, material).map((b) => b.key)).toEqual([
      'asOf',
      'adopted',
      'planStage',
      'retractedSource',
      'verified',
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
