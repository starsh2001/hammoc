/**
 * Story 61.13: small methodology-status fixtures for the dashboard next-step tests. Only the
 * fields the judgments read are meaningful; the rest is filled with neutral values.
 */

import type { BmadStatusResponse, BmadStoryStatus } from '../../types/bmadStatus.js';
import type { GrovespecStatusResponse, GrovespecTreeNode } from '../../types/grovespecStatus.js';
import type { WeavedocStatus } from '../../types/weavedocStatus.js';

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
    mineVersion: { state: 'supported', projectVersion: 3, configVersion: 3 },
    config: { paths: { inbox: 'inbox', materials: 'materials', truths: 'truths', documents: 'documents' } },
    project: { exists: true, roles: [], requiredTags: [] },
    truths: [],
    materials: [],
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
      counts: { truths: 1, tags: 0, materials: 2, documents: 0, fullText: 0, verifiedBound: 0 },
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
        truths: { verified: 1, stale: 0, failed: 0, 'legacy-unbound': 0, unrecorded: 0 },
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
