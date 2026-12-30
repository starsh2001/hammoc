/**
 * WeaveDoc status fixtures for client tests (Epic 45, Stories 45.2 · 45.3 · 45.4)
 *
 * `WeavedocStatus` is a wide payload and every WeaveDoc test file needs the
 * same shape, so the builder lives in one place — a fixture that drifts between
 * files is a fixture that stops testing the contract. (No count of those files
 * is written here on purpose: it would go quietly stale the next time one is
 * added.)
 *
 * `makeGateBlockedWeavedocStatus` matters most: it reproduces what the server
 * ACTUALLY returns for a mine that is not schema 4, which is the version skeleton PLUS the
 * gate verdict pushed into `parseErrors`. "Gate blocked with no parse errors"
 * is a state the provider cannot produce, so hand-rolling that fixture would
 * test a payload that never reaches a browser — and would miss the duplicate
 * `VER-*` display that a real v3 mine shows on the first open.
 *
 * `currentTruths` defaults to a judged mine whose counts follow the truths
 * passed in (each truth's `judgment.category`, unjudged truths counted nowhere),
 * so a test that only cares about cards gets a consistent runtime account; a
 * test about the account itself passes `currentTruths` (or `categoryCounts`).
 */

import {
  WEAVEDOC_TRUTH_CATEGORIES,
  type WeavedocChangelog,
  type WeavedocChangelogBlock,
  type WeavedocConflict,
  type WeavedocCurrentTruths,
  type WeavedocDerived,
  type WeavedocDocument,
  type WeavedocGap,
  type WeavedocIntake,
  type WeavedocListSummary,
  type WeavedocMachineState,
  type WeavedocMaterial,
  type WeavedocMineVersion,
  type WeavedocParseError,
  type WeavedocPropagation,
  type WeavedocQuestion,
  type WeavedocStatus,
  type WeavedocTruth,
  type WeavedocTruthCategory,
  type WeavedocTruthJudgment,
  type WeavedocVerification,
  type WeavedocVerifyState,
} from '@hammoc/shared';

type Counts = WeavedocDerived['counts'];
type OpenItems = WeavedocDerived['openItems'];
type VerificationCounts = Record<WeavedocVerification, number>;

export interface WeavedocStatusOverrides {
  mineVersion?: Partial<WeavedocMineVersion>;
  counts?: Partial<Counts>;
  openItems?: Partial<Omit<OpenItems, 'humanQueueOpen'>>;
  humanQueueOpen?: Partial<OpenItems['humanQueueOpen']>;
  documents?: WeavedocDocument[];
  lastConfirmed?: string | null;
  parseErrors?: WeavedocParseError[];
  /** Story 45.3 — the mine browser reads the collections, not just the rollups. */
  truths?: WeavedocTruth[];
  materials?: WeavedocMaterial[];
  tagFrequency?: WeavedocDerived['tagFrequency'];
  truthsBySource?: WeavedocDerived['truthsBySource'];
  /** Live materials no truth cites — the map offer's waiting-work gate (45.2). */
  unminedMaterialIds?: string[];
  conflictInvolvedTruthIds?: string[];
  /** `conflictsState: 'unknown'` is the fail-closed branch of the conflict lens. */
  machineState?: Partial<WeavedocMachineState>;
  /** Story 45.4 — the detail cards read the collections behind the rollups. */
  catalog?: Partial<WeavedocStatus['catalog']>;
  unconfirmedBlocks?: WeavedocChangelogBlock[];
  /** 'retired' = a one-pass (WeaveDoc 0.9.0+) runtime, which has no changelog review step. */
  confirmation?: WeavedocChangelog['confirmation'];
  /**
   * The human queue arrives INSIDE the verify state, and the section that lists
   * it also prints that state's header (SM Decision 9). One partial for both
   * keeps the queue and the `escalated` it sits under from being set apart.
   */
  verify?: Partial<WeavedocVerifyState>;
  questions?: WeavedocQuestion[];
  gaps?: WeavedocGap[];
  intake?: Partial<Record<WeavedocIntake, number>>;
  /** WeaveDoc 0.11.0 — originals waiting in the inbox and propagation. */
  inbox?: string[];
  propagation?: Partial<WeavedocPropagation>;
  materialVerification?: Partial<VerificationCounts>;
  coverage?: Partial<WeavedocDerived['coverage']>;
  /** WeaveDoc 0.12.0 — the runtime's account. Replaces the derived default whole. */
  currentTruths?: WeavedocCurrentTruths;
  /** Overrides on the derived default's category counts (the truths still set the rest). */
  categoryCounts?: Partial<Record<WeavedocTruthCategory, number>>;
  /** Overrides on the derived default's summary (authority, unknownScope …). */
  summary?: Partial<WeavedocListSummary>;
}

function zeroVerification(): VerificationCounts {
  return { verified: 0, stale: 0, failed: 0, 'legacy-unbound': 0, unrecorded: 0 };
}

/**
 * `status` stays a positional parameter and the defaults stay put: eight test
 * files call this builder, and two of them still call it with two arguments.
 */
export function makeWeavedocDocument(
  docId: string,
  status?: string,
  partial: Partial<WeavedocDocument> = {},
): WeavedocDocument {
  return {
    docId,
    ...(status !== undefined && { status }),
    citedTruths: [],
    requiredTruths: [],
    scopeTags: [],
    outputMode: 'single',
    planPath: `documents/${docId}/plan.md`,
    ...partial,
  };
}

/**
 * The one open-item shape with a nested collection — every other axis is a flat
 * row a test can write inline. `targets: []` is the default because "undecided"
 * is a legal, shipping-blocking state, not a fixture shortcut.
 */
export function makeWeavedocConflict(
  id: string,
  partial: Partial<WeavedocConflict> = {},
): WeavedocConflict {
  return {
    id,
    targets: [],
    candidates: [],
    ...partial,
  };
}

/**
 * The runtime's judgment of one card. Defaults to a usable card; `category`
 * other than `eligible` gets a matching blocker unless one is given.
 */
export function makeWeavedocJudgment(partial: Partial<WeavedocTruthJudgment> = {}): WeavedocTruthJudgment {
  const category = partial.category ?? 'eligible';
  const eligible = partial.eligible ?? category === 'eligible';
  return {
    category,
    eligible,
    axes: { V: 'verified', S: 'ok', C: 'settled', W: 'clean' },
    blockers: eligible ? [] : [`C:${category}`],
    ...partial,
  };
}

/**
 * A minimal truth card, judged usable by default. `source` is deliberately
 * absent from the defaults: a card with no usable source is a real state (the
 * server drops it from `truthsBySource`), so tests that need one say so. Pass
 * `judgment: undefined` for a card the runtime did not judge.
 */
export function makeWeavedocTruth(id: string, partial: Partial<WeavedocTruth> = {}): WeavedocTruth {
  return {
    id,
    claim: `${id} claim`,
    tags: [],
    provenance: 'stated',
    filePath: `truths/${id}.md`,
    fullText: false,
    judgment: makeWeavedocJudgment(),
    ...partial,
  };
}

function zeroCategories(): Record<WeavedocTruthCategory, number> {
  return Object.fromEntries(WEAVEDOC_TRUTH_CATEGORIES.map((c) => [c, 0])) as Record<WeavedocTruthCategory, number>;
}

/** The runtime's account, judged whole, with counts taken from the truths' own judgments. */
function judgedCurrentTruths(truths: readonly WeavedocTruth[], overrides: WeavedocStatusOverrides): WeavedocCurrentTruths {
  const counts = zeroCategories();
  for (const truth of truths) {
    const category = truth.judgment?.category as WeavedocTruthCategory | undefined;
    if (category !== undefined && category in counts) counts[category] += 1;
  }
  Object.assign(counts, overrides.categoryCounts);
  return {
    state: 'ok',
    warnings: [],
    summary: {
      authority: 'standard',
      total: Object.values(counts).reduce((sum, n) => sum + n, 0),
      counts,
      byTag: [],
      conflicts: 0,
      unknownScope: 0,
      materials: { live: 0, unmapped: 0, unmappedIds: [], unmappedTruncated: false, cardedWithoutRecord: 0 },
      fingerprint: 'fixture',
      ...overrides.summary,
    },
  };
}

export function makeWeavedocMaterial(
  id: string,
  partial: Partial<WeavedocMaterial> = {},
): WeavedocMaterial {
  return {
    id,
    topics: [],
    filePath: `materials/${id}.md`,
    intake: 'undeclared',
    verification: 'unrecorded',
    originals: [],
    ...partial,
  };
}

export function makeWeavedocStatus(overrides: WeavedocStatusOverrides = {}): WeavedocStatus {
  const documents = overrides.documents ?? [];
  const truths = overrides.truths ?? [];
  return {
    mineVersion: {
      state: 'supported',
      projectVersion: 4,
      configVersion: 4,
      ...overrides.mineVersion,
    },
    config: {
      paths: {
        inbox: 'inbox',
        materials: 'materials',
        truths: 'truths',
        documents: 'documents',
      },
    },
    project: { exists: true, roles: [], requiredTags: [] },
    truths,
    materials: overrides.materials ?? [],
    inbox: overrides.inbox ?? [],
    currentTruths: overrides.currentTruths ?? judgedCurrentTruths(truths, overrides),
    propagation: {
      state: 'not-applicable',
      owed: false,
      recordAbsent: false,
      changes: [],
      documents: [],
      ...overrides.propagation,
    },
    catalog: { exists: true, rows: [], ...overrides.catalog },
    documents,
    machineState: {
      conflictsState: 'ok',
      conflicts: [],
      idSequencesPresent: true,
      ...overrides.machineState,
    },
    changelog: {
      exists: true,
      lastConfirmed: overrides.lastConfirmed ?? null,
      unconfirmedBlocks: overrides.unconfirmedBlocks ?? [],
      ...(overrides.confirmation !== undefined && { confirmation: overrides.confirmation }),
    },
    verify: { exists: true, humanQueue: [], ...overrides.verify },
    questions: overrides.questions ?? [],
    gaps: overrides.gaps ?? [],
    derived: {
      counts: {
        truths: 0,
        tags: 0,
        materials: 0,
        documents: documents.length,
        fullText: 0,
        ...overrides.counts,
      },
      coverage: { full: 0, selected: 0, ...overrides.coverage },
      openItems: {
        conflicts: 0,
        questions: 0,
        questionsUnrecognized: 0,
        gaps: 0,
        gapsLowConf: 0,
        gapsMalformed: 0,
        unconfirmedDeltaBlocks: 0,
        staleDocuments: 0,
        propagationOwed: false,
        ...overrides.openItems,
        humanQueueOpen: {
          userOnly: 0,
          recommended: 0,
          machine: 0,
          untagged: 0,
          ...overrides.humanQueueOpen,
        },
      },
      verification: {
        materials: { ...zeroVerification(), ...overrides.materialVerification },
      },
      provenance: {},
      intake: {
        declared: 0,
        anchored: 0,
        'no-source': 0,
        'legacy-unbound': 0,
        undeclared: 0,
        ...overrides.intake,
      },
      tagFrequency: overrides.tagFrequency ?? [],
      truthsBySource: overrides.truthsBySource ?? [],
      unminedMaterialIds: overrides.unminedMaterialIds ?? [],
      conflictInvolvedTruthIds: overrides.conflictInvolvedTruthIds ?? [],
    },
    ...(overrides.parseErrors && { parseErrors: overrides.parseErrors }),
  };
}

/**
 * What an older server sends: the same payload with none of the optional fields
 * added since WeaveDoc 0.11.0 (inbox, propagation, coverage, originals) and no
 * runtime account (`currentTruths`, judgments, `requiredTruths`). A client
 * built after them meets this until that server restarts, so every card must
 * read the absence as the empty — or, for the runtime's account, unknown — value.
 */
export function makeOlderServerWeavedocStatus(overrides: WeavedocStatusOverrides = {}): WeavedocStatus {
  const status = makeWeavedocStatus(overrides);
  delete status.inbox;
  delete status.propagation;
  delete status.currentTruths;
  delete status.derived.coverage;
  delete status.derived.openItems.propagationOwed;
  status.truths = status.truths.map((truth) => {
    const old = { ...truth };
    delete old.judgment;
    return old;
  });
  status.documents = status.documents.map((doc) => {
    const old = { ...doc } as Partial<WeavedocDocument>;
    delete old.requiredTruths;
    return old as WeavedocDocument;
  });
  status.materials = status.materials.map((material) => {
    const old = { ...material };
    delete old.originals;
    return old;
  });
  return status;
}

/** Gate states keyed by diagnostic code, mirroring the provider's own gate. */
const GATE_STATE: Record<NonNullable<WeavedocMineVersion['code']>, WeavedocMineVersion['state']> = {
  'VER-V1-BRIDGE': 'migration-required',
  'VER-V2-UPGRADE': 'migration-required',
  'VER-V3-MIGRATE': 'migration-required',
  'VER-FUTURE': 'unsupported',
  'VER-DISAGREE': 'unsupported',
  'VER-NOT-INT': 'unknown',
};

/**
 * What a mine that is not schema 4 actually looks like on the wire: the version verdict, a
 * fully zeroed `derived` (content was never parsed), `conflicts: null` from the
 * fail-closed machine state — and the gate verdict ALSO carried as a
 * `parseErrors` row, exactly as `weavedocStatusService.getStatus` emits it.
 */
export function makeGateBlockedWeavedocStatus(
  code: NonNullable<WeavedocMineVersion['code']>,
  versions: { projectVersion?: number | null; configVersion?: number | null } = {},
): WeavedocStatus {
  const status = makeWeavedocStatus({
    mineVersion: {
      state: GATE_STATE[code],
      code,
      // `??` would be wrong here: `null` is a MEANINGFUL version value
      // (VER-NOT-INT reports an unreadable field as null), not an omission.
      projectVersion: versions.projectVersion === undefined ? 3 : versions.projectVersion,
      configVersion: versions.configVersion === undefined ? 3 : versions.configVersion,
    },
    openItems: { conflicts: null },
    parseErrors: [
      {
        source: 'project',
        file: 'project.md',
        message: 'contents were not parsed',
        code,
      },
    ],
  });
  status.project = { exists: false, roles: [], requiredTags: [] };
  status.catalog = { exists: false, rows: [] };
  status.machineState = { conflictsState: 'unknown', conflicts: [], idSequencesPresent: false };
  status.changelog = { exists: false, lastConfirmed: null, unconfirmedBlocks: [] };
  status.verify = { exists: false, humanQueue: [] };
  // A closed gate gets no runtime account (the type: "absent on a closed version gate").
  delete status.currentTruths;
  return status;
}
