/**
 * computeWeavedocOffers Tests
 * [Source: Story 45.2 - Task 1.4; WeaveDoc 0.12.0 schema 4 (handoff §3)]
 */

import { describe, it, expect } from 'vitest';
import type { WeavedocStatus, WeavedocTruth } from '@hammoc/shared';
import { computeWeavedocOffers } from '../weavedocOffers';
import {
  makeWeavedocDocument as doc,
  makeWeavedocJudgment,
  makeWeavedocStatus as makeStatus,
  makeWeavedocTruth,
} from '../../test-utils/weavedocFixtures';

const keys = (status: WeavedocStatus) => computeWeavedocOffers(status).offers.map((o) => o.key);

/** `n` cards whose verification (V) the runtime reports with the given word. */
const judgedV = (n: number, V: string, from = 0): WeavedocTruth[] =>
  Array.from({ length: n }, (_, i) =>
    makeWeavedocTruth(`t${from + i}`, { judgment: makeWeavedocJudgment({ axes: { V, S: 'ok', C: 'settled', W: 'clean' } }) }),
  );

describe('computeWeavedocOffers', () => {
  describe('phase detection', () => {
    it('reads an entirely empty mine as the empty phase and offers gather', () => {
      const result = computeWeavedocOffers(makeStatus({}));

      expect(result.phase).toBe('empty');
      expect(result.offers[0]).toEqual({
        key: 'gather',
        skillCommand: 'weavedoc gather',
        primary: true,
      });
      // Nothing else can be offered on an empty mine.
      expect(result.offers).toHaveLength(1);
    });

    it('reads materials the extraction ledger records as done as ready, even with zero truths', () => {
      // Every element skipped with a reason, or a selected map that needed no card: coverage says done.
      const result = computeWeavedocOffers(makeStatus({ counts: { materials: 1 }, unminedMaterialIds: [] }));

      expect(result.phase).toBe('mine-ready');
      expect(result.offers.some((o) => o.key === 'map')).toBe(false);
    });

    it('reads materials without truths as the extracting phase and offers map', () => {
      const result = computeWeavedocOffers(
        makeStatus({ counts: { materials: 4 }, unminedMaterialIds: ['m001', 'm002', 'm003', 'm004'] }),
      );

      expect(result.phase).toBe('extracting');
      expect(result.offers[0]).toEqual({
        key: 'map',
        skillCommand: 'weavedoc map',
        primary: true,
      });
      // The conditional map offer is suppressed — it is already the primary.
      expect(result.offers.filter((o) => o.key === 'map')).toHaveLength(1);
    });

    it('reads truths without documents as the mine-ready phase and offers plan', () => {
      const result = computeWeavedocOffers(makeStatus({ counts: { truths: 263, materials: 37 } }));

      expect(result.phase).toBe('mine-ready');
      expect(result.offers[0]).toEqual({
        key: 'plan',
        skillCommand: 'weavedoc plan',
        primary: true,
      });
    });

    it('reads truths plus documents as the documenting phase', () => {
      const result = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10 }, documents: [doc('d001', 'planned')] }),
      );

      expect(result.phase).toBe('documenting');
    });
  });

  describe('documenting primary — least progressed non-done document', () => {
    it.each([
      ['planned', 'write'],
      ['drafting', 'review'],
      ['reviewing', 'refine'],
      ['stale', 'review'],
    ])('maps a %s document to the %s offer', (docStatus, expected) => {
      const result = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10 }, documents: [doc('d001', docStatus)] }),
      );

      expect(result.offers[0]).toEqual({
        key: expected,
        skillCommand: `weavedoc ${expected}`,
        primary: true,
      });
    });

    it('breaks a planned/stale tie by the contract array index, so planned wins', () => {
      // stale sits at the END of WEAVEDOC_DOC_STATUSES — the stale document's
      // urgency is carried by the human-turn card, not by this offer.
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10 },
          documents: [doc('d001', 'stale'), doc('d002', 'planned')],
        }),
      );

      expect(result.offers[0].key).toBe('write');
    });

    it('keeps the server document order on an index tie', () => {
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10 },
          documents: [doc('d001', 'reviewing'), doc('d002', 'reviewing')],
        }),
      );

      expect(result.offers[0].key).toBe('refine');
    });

    it.each([
      ['every document is done', [doc('d001', 'done'), doc('d002', 'done')]],
      ['every status falls outside the contract map', [doc('d001', 'archived')]],
      ['no document carries a status at all', [doc('d001')]],
    ])('folds the primary to plan when %s', (_label, documents) => {
      const result = computeWeavedocOffers(makeStatus({ counts: { truths: 10 }, documents }));

      expect(result.phase).toBe('documenting');
      expect(result.offers[0]).toEqual({
        key: 'plan',
        skillCommand: 'weavedoc plan',
        primary: true,
      });
      // The primary slot is never vacant, so no conditional offer inherits it.
      expect(result.offers[0].primary).toBe(true);
    });
  });

  describe('conflict-first primary (owner ruling 2026-08-25)', () => {
    it('promotes conflict ruling to the primary and demotes the phase offer', () => {
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10 },
          documents: [doc('d001', 'planned')],
          openItems: { conflicts: 2 },
        }),
      );

      // The one thing that blocks shipping takes the recommendation slot…
      expect(result.offers[0]).toEqual({
        key: 'conflicts',
        skillCommand: 'weavedoc map',
        primary: true,
        reasonCount: 2,
      });
      // …and the phase's own step stays listed, demoted — never hidden:
      // upstream keeps document work legal while conflicts are open.
      expect(result.offers[1]).toEqual({ key: 'write', skillCommand: 'weavedoc write' });
    });

    it('does NOT claim the primary on an UNKNOWN conflict state', () => {
      // null is "the state file could not be read", not a count — a fail-closed
      // unknown never manufactures a ruling recommendation.
      const result = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10 }, openItems: { conflicts: null } }),
      );

      expect(result.offers[0].key).toBe('plan');
      expect(keys(makeStatus({ counts: { truths: 10 }, openItems: { conflicts: null } }))).not.toContain(
        'conflicts',
      );
    });

    it('keeps a single map row when the demoted phase offer IS map', () => {
      // Extracting phase + open conflict: the demoted map carries the unmined
      // reason, and the conditional map does not duplicate it.
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { materials: 3 },
          unminedMaterialIds: ['m001', 'm002'],
          openItems: { conflicts: 1 },
        }),
      );

      expect(result.offers[0].key).toBe('conflicts');
      const maps = result.offers.filter((o) => o.key === 'map');
      expect(maps).toHaveLength(1);
      expect(maps[0].reasonCount).toBe(2);
    });

    it('trims from the tail when the conflict primary pushes past the cap', () => {
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10, materials: 5 },
          unminedMaterialIds: ['m001'],
          truths: judgedV(4, 'unverified'),
          documents: [doc('d001', 'drafting')],
          openItems: { conflicts: 1 },
        }),
      );

      expect(result.offers.map((o) => o.key)).toEqual(['conflicts', 'review', 'map', 'verify']);
    });
  });

  describe('conditional offers', () => {
    it('offers map when unmined materials wait outside the extracting phase', () => {
      expect(
        keys(
          makeStatus({ counts: { truths: 10, materials: 5 }, unminedMaterialIds: ['m003', 'm004'] }),
        ),
      ).toContain('map');
    });

    it('omits map when every live material is already mined', () => {
      // Materials exist, but each is cited by a truth (source OR corroboration),
      // so the server sends an empty unmined set and the dead offer folds away.
      expect(
        keys(makeStatus({ counts: { truths: 10, materials: 5 }, unminedMaterialIds: [] })),
      ).not.toContain('map');
    });

    it('carries the unmined count as the map offer reason', () => {
      const map = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10, materials: 5 }, unminedMaterialIds: ['m003', 'm004'] }),
      ).offers.find((o) => o.key === 'map');
      expect(map?.reasonCount).toBe(2);
    });

    it.each([['unverified'], ['failed'], ['unknown'], ['a-word-the-runtime-adds-later']])(
      'offers verify when a card reports V %s',
      (V) => {
        expect(keys(makeStatus({ counts: { truths: 10 }, truths: judgedV(1, V) }))).toContain('verify');
      },
    );

    it('omits verify when every card is verified or carried over from v3', () => {
      expect(
        keys(makeStatus({ counts: { truths: 10 }, truths: [...judgedV(8, 'verified'), ...judgedV(2, 'carried', 8)] })),
      ).not.toContain('verify');
    });

    it('carries the unsettled-verification count as the verify offer reason', () => {
      const verify = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10 }, truths: [...judgedV(3, 'unverified'), ...judgedV(2, 'failed', 3)] }),
      ).offers.find((o) => o.key === 'verify');
      expect(verify?.reasonCount).toBe(5);
    });

    // Handoff §3: a currency re-judgment is verify's work even with zero V debt.
    it("offers verify for the runtime's re-judgment queue even when no card owes verification", () => {
      const verify = computeWeavedocOffers(
        makeStatus({ counts: { truths: 10 }, truths: judgedV(3, 'verified'), categoryCounts: { review: 2 } }),
      ).offers.find((o) => o.key === 'verify');
      expect(verify).toEqual({ key: 'verify', skillCommand: 'weavedoc verify', reasonCount: 0, reasonReview: 2 });
    });

    it('does not read an unjudged mine as nothing to verify', () => {
      const verify = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10 },
          truths: [makeWeavedocTruth('t1', { judgment: undefined })],
          currentTruths: { state: 'unknown', reason: 'currency-unreadable', warnings: [] },
        }),
      ).offers.find((o) => o.key === 'verify');
      expect(verify).toEqual({ key: 'verify', skillCommand: 'weavedoc verify', reasonCount: 0, judgmentUnknown: true });

      // An absent account (an older server) is the same unknown.
      const older = makeStatus({ counts: { truths: 10 } });
      delete older.currentTruths;
      expect(keys(older)).toContain('verify');
    });

    it('claims no unknown on a mine with no truths to judge', () => {
      expect(
        keys(makeStatus({ counts: { materials: 2 }, currentTruths: { state: 'unknown', reason: 'failed', warnings: [] } })),
      ).not.toContain('verify');
    });

    it('offers gaps once the mine holds truths', () => {
      expect(keys(makeStatus({ counts: { truths: 1 } }))).toContain('gaps');
    });

    it('omits gaps on a mine with no truths', () => {
      expect(keys(makeStatus({ counts: { materials: 3 } }))).not.toContain('gaps');
    });
  });

  describe('ordering and cap', () => {
    it('keeps the primary first and the conditional offers in map → verify → gaps order', () => {
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 10, materials: 5 },
          unminedMaterialIds: ['m001'],
          truths: judgedV(4, 'unverified'),
          documents: [doc('d001', 'drafting')],
        }),
      );

      expect(result.offers.map((o) => o.key)).toEqual(['review', 'map', 'verify', 'gaps']);
      expect(result.offers[0].primary).toBe(true);
      expect(result.offers.slice(1).every((o) => o.primary === undefined)).toBe(true);
    });

    it('never exceeds four offers', () => {
      const result = computeWeavedocOffers(
        makeStatus({
          counts: { truths: 99, materials: 99 },
          unminedMaterialIds: ['m001', 'm002'],
          truths: judgedV(27, 'unverified'),
          documents: [doc('d001', 'planned'), doc('d002', 'drafting')],
        }),
      );

      expect(result.offers).toHaveLength(4);
    });
  });

  it('emits bare skill commands with the exact WeaveDoc spelling', () => {
    // A typo here dispatches a slash command that does not exist in the session.
    const commands = new Set<string>();
    for (const status of [
      makeStatus({}),
      makeStatus({ counts: { materials: 2 } }),
      makeStatus({
        counts: { truths: 5, materials: 2 },
        unminedMaterialIds: ['m001'],
        truths: judgedV(1, 'failed'),
      }),
      makeStatus({ counts: { truths: 5 }, documents: [doc('d001', 'planned')] }),
      makeStatus({ counts: { truths: 5 }, documents: [doc('d002', 'drafting')] }),
      makeStatus({ counts: { truths: 5 }, documents: [doc('d003', 'reviewing')] }),
      makeStatus({ counts: { truths: 5 }, openItems: { conflicts: 1 } }),
    ]) {
      for (const offer of computeWeavedocOffers(status).offers) {
        commands.add(offer.skillCommand);
        // `conflicts` is the one display key without a skill of its own name:
        // ruling is map's step 5, so it launches map.
        const expected = offer.key === 'conflicts' ? 'weavedoc map' : `weavedoc ${offer.key}`;
        expect(offer.skillCommand).toBe(expected);
      }
    }

    expect([...commands].sort()).toEqual([
      'weavedoc gaps',
      'weavedoc gather',
      'weavedoc map',
      'weavedoc plan',
      'weavedoc refine',
      'weavedoc review',
      'weavedoc verify',
      'weavedoc write',
    ]);
  });
});

// WeaveDoc 0.11.0+ — the inbox, owed propagation and material conversions.
describe('computeWeavedocOffers (WeaveDoc 0.11.0+)', () => {
  it("reads a mine with materials but no truths as ready when the runtime's debt list is empty", () => {
    const result = computeWeavedocOffers(makeStatus({ counts: { materials: 3 } }));

    expect(result.phase).toBe('mine-ready');
    expect(result.offers[0]).toMatchObject({ key: 'plan', primary: true });
    expect(result.offers.map((o) => o.key)).not.toContain('map');
  });

  it('keeps the extracting phase while a material still owes extraction', () => {
    const result = computeWeavedocOffers(
      makeStatus({ counts: { materials: 3 }, unminedMaterialIds: ['m003'] }),
    );

    expect(result.phase).toBe('extracting');
    expect(result.offers[0]).toMatchObject({ key: 'map', primary: true });
  });

  it('offers gather for originals waiting in the inbox', () => {
    const offers = computeWeavedocOffers(
      makeStatus({ counts: { truths: 2, materials: 1 }, inbox: ['a.pdf', 'b.docx'] }),
    ).offers;

    expect(offers.find((o) => o.key === 'gather')).toEqual({ key: 'gather', skillCommand: 'weavedoc gather', reasonCount: 2 });
  });

  it('brings map back for owed propagation, with the documents it would mark', () => {
    const offers = computeWeavedocOffers(
      makeStatus({
        counts: { truths: 2, materials: 2, documents: 1 },
        documents: [doc('d1', 'done')],
        openItems: { propagationOwed: true },
        propagation: {
          state: 'ok',
          owed: true,
          recordAbsent: true,
          changes: ['(no record)'],
          documents: [{ docId: 'd1', certain: false, reason: 'no propagation record yet' }],
        },
      }),
    ).offers;

    expect(offers.find((o) => o.key === 'map')).toEqual({
      key: 'map',
      skillCommand: 'weavedoc map',
      propagationDocuments: 1,
    });
  });

  it('never reads an unknown propagation state as a reason', () => {
    const offers = computeWeavedocOffers(
      makeStatus({ counts: { truths: 2, materials: 2, documents: 1 }, openItems: { propagationOwed: null } }),
    ).offers;

    expect(offers.map((o) => o.key)).not.toContain('map');
  });

  it('counts material conversions apart from cards in the verify offer', () => {
    const offers = computeWeavedocOffers(
      makeStatus({
        counts: { truths: 2, materials: 3 },
        truths: judgedV(2, 'verified'),
        materialVerification: { unrecorded: 2, failed: 1, verified: 1 },
      }),
    ).offers;

    expect(offers.find((o) => o.key === 'verify')).toEqual({
      key: 'verify',
      skillCommand: 'weavedoc verify',
      reasonCount: 0,
      reasonMaterials: 3,
    });
  });
});
