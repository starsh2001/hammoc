/**
 * Story 61.13: small methodology-status fixtures for the dashboard next-step tests. Only the
 * fields the judgments read are meaningful; the rest is filled with neutral values.
 */

import type { BmadStatusResponse, BmadStoryStatus } from '../../types/bmadStatus.js';
import type { GrovespecStatusResponse, GrovespecTreeNode } from '../../types/grovespecStatus.js';
import type { WeavedocStatus } from '../../types/weavedocStatus.js';
import type { GrovespecNextAnswer, GrovespecStatusResponseV2 } from '../../types/grovespecStatusV2.js';

export function bmadStatus(over: {
  prd?: boolean;
  architecture?: boolean;
  supplementary?: Array<{ key: string; exists: boolean }>;
  epics?: Array<{ number: number | string; stories: BmadStoryStatus[]; plannedStories?: number; plannedStoryIds?: string[] }>;
} = {}): BmadStatusResponse {
  return {
    config: {},
    documents: {
      prd: { exists: over.prd ?? true, path: 'docs/prd.md' },
      architecture: { exists: over.architecture ?? true, path: 'docs/architecture.md' },
      supplementary: (over.supplementary ?? []).map((d) => ({ ...d, label: d.key.toUpperCase(), path: `docs/${d.key}.md` })),
    },
    auxiliaryDocuments: [],
    epics: (over.epics ?? []).map((e) => ({ name: `Epic ${e.number}`, ...e })),
  };
}

export function story(file: string, status: string, extra: Partial<BmadStoryStatus> = {}): BmadStoryStatus {
  return { file, status, ...extra };
}

export function grovespecNode(id: string, status: string, extra: Partial<GrovespecTreeNode> = {}): GrovespecTreeNode {
  return { id, name: `Node ${id}`, status, blockedBy: [], children: [], ...extra };
}

export function grovespecStatus(over: Partial<GrovespecStatusResponse> & { actionableIds?: string[] } = {}): GrovespecStatusResponse {
  const tree = over.tree ?? [];
  const flat: GrovespecTreeNode[] = [];
  const walk = (nodes: GrovespecTreeNode[]) => nodes.forEach((n) => { flat.push(n); walk(n.children); });
  walk(tree);
  const done = flat.filter((n) => n.status === 'done').length;
  return {
    formatVersion: { state: 'supported', declared: '1' } as GrovespecStatusResponse['formatVersion'],
    config: { paths: { review: '.grovespec/reviews' } } as unknown as GrovespecStatusResponse['config'],
    tree,
    derived: {
      statusCounts: {} as GrovespecStatusResponse['derived']['statusCounts'],
      progress: { done, total: flat.length },
      nodeCount: flat.length,
      maxDepth: 1,
      actionableIds: over.actionableIds ?? [],
      confirmGateIds: [],
      fixNeededIds: [],
      escalated: [],
      ...over.derived,
    },
    reviews: over.reviews ?? [],
    specDocs: {
      brief: { exists: true, path: 'brief.md' },
      conventions: { exists: true, path: 'conventions.md' },
      tree: { exists: true, path: 'tree.md' },
      ref: { exists: false, path: 'ref', fileCount: 0 },
      findings: { exists: false, path: 'findings.md' },
      restructuring: { exists: false, path: 'restructuring.md' },
      taskFileCount: flat.length,
      ...over.specDocs,
    } as GrovespecStatusResponse['specDocs'],
    ...(over.recheck ? { recheck: over.recheck } : {}),
    ...(over.milestone ? { milestone: over.milestone } : {}),
    ...(over.formatVersion ? { formatVersion: over.formatVersion } : {}),
  };
}

/** A supported WeaveDoc mine with one of every open item (and the legacy re-attest notice). */
export function weavedocStatus(over: Partial<WeavedocStatus> = {}): WeavedocStatus {
  const base = {
    mineVersion: { state: 'supported', projectVersion: 4, configVersion: 4 },
    config: { paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' } },
    project: { exists: true, roles: [], requiredTags: [] },
    truths: [],
    materials: [],
    currentTruths: {
      state: 'ok',
      warnings: [],
      summary: {
        authority: 'standard',
        total: 1,
        counts: { eligible: 1, pending: 0, review: 0, unknown: 0, inflight: 0, blocked: 0, uncurated: 0, unverified: 0 },
        byTag: [],
        conflicts: 1,
        unknownScope: 0,
        materials: { live: 2, unmapped: 0, unmappedIds: [], unmappedTruncated: false, cardedWithoutRecord: 0 },
        fingerprint: 'f0',
      },
    },
    catalog: { exists: true, rows: [{ id: 'm001', title: 'Interview' }] },
    documents: [],
    machineState: {
      conflictsState: 'ok',
      idSequencesPresent: true,
      conflicts: [
        {
          id: 'c-001',
          targets: ['t001'],
          candidates: [
            { claim: 'Ships in May', source: 'm001' },
            { claim: 'Ships in June', source: 'm002' },
          ],
        },
      ],
    },
    changelog: {
      exists: true,
      lastConfirmed: null,
      unconfirmedBlocks: [{ date: '2026-10-01', heading: 'map run', added: 1, edited: 0, removed: 0, entries: [{ kind: 'added', text: 't001' }] }],
    },
    verify: {
      exists: true,
      humanQueue: [
        { state: 'open', ownership: 'user-only', text: 'Pick the launch market', untagged: false, file: 'documents/d001/review.md' },
        { state: 'ruled', ownership: 'machine', text: 'Already closed', untagged: false },
      ],
    },
    questions: [
      { status: 'open', text: 'Who owns billing?', waiting: true, unrecognized: false },
      { status: 'answered', text: 'Old question', waiting: false, unrecognized: false },
    ],
    gaps: [
      { section: 'open', kind: 'declared', conf: 'high', text: 'Pricing tiers are undefined', malformed: false },
      { section: 'open', kind: 'reference', conf: 'low', text: 'Maybe a glossary', malformed: false },
      { section: 'open', text: 'unreadable', malformed: true },
      { section: 'accepted', kind: 'declared', text: 'Out of scope', malformed: false },
    ],
    derived: {
      counts: { truths: 1, tags: 0, materials: 2, documents: 0, fullText: 0 },
      openItems: {
        conflicts: 1,
        questions: 1,
        questionsUnrecognized: 0,
        gaps: 1,
        gapsLowConf: 1,
        gapsMalformed: 1,
        humanQueueOpen: { userOnly: 1, recommended: 0, machine: 0, untagged: 0 },
        unconfirmedDeltaBlocks: 1,
        staleDocuments: 0,
      },
      verification: {
        materials: { verified: 2, stale: 0, failed: 0, 'legacy-unbound': 0, unrecorded: 0 },
      },
      provenance: {},
      intake: {},
      tagFrequency: [],
      truthsBySource: [],
      unminedMaterialIds: [],
      conflictInvolvedTruthIds: [],
    },
    parseErrors: [{ source: 'ledger', file: 'truths/verify-ledger.tsv', message: 'legacy rows', severity: 'notice' }],
  };
  return { ...base, ...over } as unknown as WeavedocStatus;
}

/** A GroveSpec 1.0 (format 2) answer: two packages, the runtime's `next` as given. */
export function grovespecNext(over: Partial<GrovespecNextAnswer> = {}): GrovespecNextAnswer {
  return { runnable: true, kind: 'package', target: 'WP-1', step: 'build', skill: 'grovespec-package', model: 'opus', lines: ['next: WP-1 build → grovespec-package (model: opus)'], ...over };
}

export function grovespecStatusV2(over: Partial<GrovespecStatusResponseV2> = {}): GrovespecStatusResponseV2 {
  const base: GrovespecStatusResponseV2 = {
    format: '2',
    formatVersion: { state: 'supported', declared: '2' } as GrovespecStatusResponseV2['formatVersion'],
    config: { ask: 'decisions', paths: { brief: 'docs/brief.md', tree: 'docs/tree.md', conventions: 'docs/conventions.md', specs: 'docs/specs/', ref: 'docs/ref/', issues: 'docs/issues/', packages: 'docs/packages/', review: '.grovespec/review/' } },
    tree: [grovespecNode('SPEC-1', 'built', { children: [grovespecNode('SPEC-2', 'in-progress', { package: 'WP-1' }), grovespecNode('SPEC-3', 'planned')] })],
    derived: { recordCounts: { planned: 1, 'in-progress': 1, built: 1 }, progress: { done: 1, total: 3 }, nodeCount: 3, maxDepth: 2, driftIds: [] },
    packages: [
      { id: 'WP-1', title: 'the totals row', stage: 'main', status: 'open', model: 'opus', nodes: ['SPEC-2'], after: [], works: [{ id: 'W1', title: 'totals', status: 'In Progress' }], filePath: 'docs/packages/WP-1.md' },
      { id: 'WP-2', title: 'the export button', stage: 'main', status: 'planned', model: 'sonnet', nodes: ['SPEC-3'], after: ['WP-1'], works: [], filePath: 'docs/packages/WP-2.md' },
    ],
    decisions: [],
    next: grovespecNext(),
    treeGate: null,
    step: null,
    stage: 'main',
    retro: { owed: false, n: null, anchor: null, broken: null, records: [] },
    hotfixes: { owed: [], broken: null },
    backlog: { issues: 0, urgent: 0, total: 0, followups: 0, findings: 0, restructuring: 0, requests: 0 },
    planDue: false,
    packageProblems: [],
    driftProblem: null,
    reviews: [],
    releases: [],
    specDocs: {
      brief: { exists: true, path: 'docs/brief.md' }, conventions: { exists: true, path: 'docs/conventions.md' }, tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref/', fileCount: 0 }, issues: { exists: false, path: 'docs/issues/', fileCount: 0 },
      packages: { exists: true, path: 'docs/packages/' }, taskFileCount: 3,
    },
  };
  return { ...base, ...over };
}
