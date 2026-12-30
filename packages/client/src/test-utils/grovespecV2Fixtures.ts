/**
 * GroveSpec format-2 (GroveSpec 1.0) status fixtures for client tests.
 *
 * The same shape as the shared package's `grovespecStatusV2` / `grovespecNext`
 * (packages/shared/src/utils/__tests__/methodologyFixtures.ts) — client tests
 * cannot import the shared package's test files, so the shape is copied here
 * once rather than hand-rolled per test file. Synthetic: two packages (WP-1
 * open with one work in progress, WP-2 planned after it), a three-node tree
 * (SPEC-1 built; SPEC-2 in progress in WP-1; SPEC-3 planned), and the runtime's
 * `next` naming WP-1's build step.
 */

import type { GrovespecNextAnswer, GrovespecStatusResponseV2, GrovespecTreeNode } from '@hammoc/shared';

export function grovespecNodeV2(id: string, status: string, extra: Partial<GrovespecTreeNode> = {}): GrovespecTreeNode {
  return { id, name: `Node ${id}`, status, blockedBy: [], children: [], filePath: `docs/specs/${id}.md`, ...extra };
}

export function grovespecNextV2(over: Partial<GrovespecNextAnswer> = {}): GrovespecNextAnswer {
  return {
    runnable: true,
    kind: 'package',
    target: 'WP-1',
    step: 'build',
    skill: 'grovespec-package',
    model: 'opus',
    lines: ['next: WP-1 build → grovespec-package (model: opus)'],
    ...over,
  };
}

export function grovespecStatusV2(over: Partial<GrovespecStatusResponseV2> = {}): GrovespecStatusResponseV2 {
  const base: GrovespecStatusResponseV2 = {
    format: '2',
    formatVersion: { state: 'supported', declared: '2' } as GrovespecStatusResponseV2['formatVersion'],
    config: {
      ask: 'decisions',
      paths: {
        brief: 'docs/brief.md',
        tree: 'docs/tree.md',
        conventions: 'docs/conventions.md',
        specs: 'docs/specs/',
        ref: 'docs/ref/',
        issues: 'docs/issues/',
        packages: 'docs/packages/',
        review: '.grovespec/review/',
      },
    },
    tree: [
      grovespecNodeV2('SPEC-1', 'built', {
        name: 'app shell',
        children: [
          grovespecNodeV2('SPEC-2', 'in-progress', { name: 'totals', package: 'WP-1' }),
          grovespecNodeV2('SPEC-3', 'planned', { name: 'export', blockedBy: ['SPEC-2'] }),
        ],
      }),
    ],
    derived: {
      recordCounts: { planned: 1, 'in-progress': 1, built: 1 },
      progress: { done: 1, total: 3 },
      nodeCount: 3,
      maxDepth: 2,
      driftIds: [],
    },
    packages: [
      {
        id: 'WP-1',
        title: 'the totals row',
        stage: 'main',
        status: 'open',
        model: 'opus',
        nodes: ['SPEC-2'],
        after: [],
        works: [{ id: 'W1', title: 'totals', status: 'In Progress' }],
        filePath: 'docs/packages/WP-1.md',
      },
      {
        id: 'WP-2',
        title: 'the export button',
        stage: 'main',
        status: 'planned',
        model: 'sonnet',
        nodes: ['SPEC-3'],
        after: ['WP-1'],
        works: [],
        filePath: 'docs/packages/WP-2.md',
      },
    ],
    decisions: [],
    next: grovespecNextV2(),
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
      brief: { exists: true, path: 'docs/brief.md' },
      conventions: { exists: true, path: 'docs/conventions.md' },
      tree: { exists: true, path: 'docs/tree.md' },
      ref: { exists: false, path: 'docs/ref/', fileCount: 0 },
      issues: { exists: false, path: 'docs/issues/', fileCount: 0 },
      packages: { exists: true, path: 'docs/packages/' },
      taskFileCount: 3,
    },
  };
  return { ...base, ...over };
}

/** The runtime did not answer: every runtime-owned field empty, the reason in `runtimeProblem`. */
export function grovespecStatusV2Unanswered(problem = 'status --json exited 1: config.yaml: version 2 needs runtime 1.0'): GrovespecStatusResponseV2 {
  return grovespecStatusV2({
    packages: [],
    decisions: [],
    next: null,
    treeGate: null,
    stage: null,
    backlog: { issues: 0, urgent: 0, total: 0, followups: 0, findings: 0, restructuring: 0, requests: 0 },
    runtimeProblem: problem,
    parseErrors: [{ source: 'runtime', file: '.grovespec/config.yaml', message: problem }],
  });
}
