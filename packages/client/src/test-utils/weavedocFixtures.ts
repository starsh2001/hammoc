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
 * ACTUALLY returns for a non-v3 mine, which is the version skeleton PLUS the
 * gate verdict pushed into `parseErrors`. "Gate blocked with no parse errors"
 * is a state the provider cannot produce, so hand-rolling that fixture would
 * test a payload that never reaches a browser — and would miss the duplicate
 * `VER-*` display that a real v2 mine shows on the first open.
 */

import type {
  WeavedocChangelog,
  WeavedocChangelogBlock,
  WeavedocConflict,
  WeavedocDerived,
  WeavedocDocument,
  WeavedocEffects,
  WeavedocGap,
  WeavedocIntake,
  WeavedocMachineState,
  WeavedocMaterial,
  WeavedocMineVersion,
  WeavedocParseError,
  WeavedocPropagation,
  WeavedocQuestion,
  WeavedocStatus,
  WeavedocTruth,
  WeavedocVerification,
  WeavedocVerifyState,
} from '@hammoc/shared';

type Counts = WeavedocDerived['counts'];
type OpenItems = WeavedocDerived['openItems'];
type VerificationCounts = Record<WeavedocVerification, number>;

export interface WeavedocStatusOverrides {
  mineVersion?: Partial<WeavedocMineVersion>;
  counts?: Partial<Counts>;
  openItems?: Partial<Omit<OpenItems, 'humanQueueOpen'>>;
  humanQueueOpen?: Partial<OpenItems['humanQueueOpen']>;
  truthVerification?: Partial<VerificationCounts>;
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
  /** WeaveDoc 0.11.0 — originals waiting in the inbox, runtime-read effects and propagation. */
  inbox?: string[];
  effects?: Partial<WeavedocEffects>;
  propagation?: Partial<WeavedocPropagation>;
  materialVerification?: Partial<VerificationCounts>;
  coverage?: Partial<WeavedocDerived['coverage']>;
  answerableMaterialIds?: string[];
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
 * A minimal truth card. `source` is deliberately absent from the defaults: a
 * card with no usable source is a real state (the server drops it from
 * `truthsBySource`), so tests that need one say so.
 */
export function makeWeavedocTruth(id: string, partial: Partial<WeavedocTruth> = {}): WeavedocTruth {
  return {
    id,
    claim: `${id} claim`,
    tags: [],
    provenance: 'stated',
    body: `${id} body`,
    filePath: `truths/${id}.md`,
    fullText: false,
    verification: 'unrecorded',
    ...partial,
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
    // A material older than WeaveDoc 0.11.0 has no answer_basis: it answers through its cards.
    answerBasis: 'truths',
    originals: [],
    ...partial,
  };
}

export function makeWeavedocStatus(overrides: WeavedocStatusOverrides = {}): WeavedocStatus {
  const documents = overrides.documents ?? [];
  return {
    mineVersion: {
      state: 'supported',
      projectVersion: 3,
      configVersion: 3,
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
    truths: overrides.truths ?? [],
    materials: overrides.materials ?? [],
    inbox: overrides.inbox ?? [],
    effects: { state: 'none', displaced: [], corrections: [], malformedLines: [], ...overrides.effects },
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
        verifiedBound: 0,
        fragmentsBasis: 0,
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
        pendingDisplacements: 0,
        correctionsToCheck: 0,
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
        truths: { ...zeroVerification(), ...overrides.truthVerification },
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
      answerableMaterialIds: overrides.answerableMaterialIds ?? [],
      conflictInvolvedTruthIds: overrides.conflictInvolvedTruthIds ?? [],
    },
    ...(overrides.parseErrors && { parseErrors: overrides.parseErrors }),
  };
}

/**
 * What an older (pre-0.11.0) server sends: the same payload with none of the
 * WeaveDoc 0.11.0 fields. A client built after them meets this until that
 * server restarts, so every card must read the absence as the empty value.
 */
export function makePre011WeavedocStatus(overrides: WeavedocStatusOverrides = {}): WeavedocStatus {
  const status = makeWeavedocStatus(overrides);
  delete status.inbox;
  delete status.effects;
  delete status.propagation;
  delete status.derived.coverage;
  delete status.derived.answerableMaterialIds;
  delete status.derived.counts.fragmentsBasis;
  delete status.derived.openItems.pendingDisplacements;
  delete status.derived.openItems.correctionsToCheck;
  delete status.derived.openItems.propagationOwed;
  status.materials = status.materials.map((material) => {
    const old = { ...material };
    delete old.answerBasis;
    delete old.originals;
    return old;
  });
  return status;
}

/** Gate states keyed by diagnostic code, mirroring the provider's own gate. */
const GATE_STATE: Record<NonNullable<WeavedocMineVersion['code']>, WeavedocMineVersion['state']> = {
  'VER-V1-BRIDGE': 'migration-required',
  'VER-V2-UPGRADE': 'migration-required',
  'VER-FUTURE': 'unsupported',
  'VER-DISAGREE': 'unsupported',
  'VER-NOT-INT': 'unknown',
};

/**
 * What a non-v3 mine actually looks like on the wire: the version verdict, a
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
      projectVersion: versions.projectVersion === undefined ? 2 : versions.projectVersion,
      configVersion: versions.configVersion === undefined ? 2 : versions.configVersion,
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
  return status;
}
