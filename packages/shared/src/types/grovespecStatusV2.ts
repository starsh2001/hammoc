/**
 * GroveSpec format 2 status types (GroveSpec 1.0) — the second member of the
 * GroveSpec response family on the unified methodology-status endpoint.
 *
 * Format 2 changed four things a reader sees (FORMATS.md "Format 1 → 2"): a
 * node's `status` is a RECORD (`planned` · `in-progress` · `built`) the runtime
 * writes from the packages; a work package is its own file under
 * `paths.packages`; the backlog is issue files under `paths.issues`; a gate
 * record is a package's (`WP-N.review.yaml`) or the tree's
 * (`tree.verify.yaml`) — node records stay as history and are not evidence.
 *
 * Most of this response is the 1.0 runtime's own `status --json` (protocol
 * `grovespec-status/v2`), above all `next` — the runtime's routing answer,
 * which the dashboard shows and never re-derives. The files are read only for
 * what the runtime does not print (the tree's shape, a Task's role/origin, the
 * review records' rounds, the version records).
 */

import type {
  GrovespecFormatVersion,
  GrovespecHotfixState,
  GrovespecParseError,
  GrovespecReviewCycle,
  GrovespecStatusResponse,
  GrovespecTreeNode,
} from './grovespecStatus.js';
import type { GrovespecUpgradeOffer } from './grovespecUpgrade.js';

/** A node's record status (FORMATS.md "Record status") — written by the runtime only. */
export const GROVESPEC_RECORD_STATUSES = ['planned', 'in-progress', 'built'] as const;
export type GrovespecRecordStatus = (typeof GROVESPEC_RECORD_STATUSES)[number];

/** A work package's status — the runtime writes it (FORMATS.md "Work packages"). */
export const GROVESPEC_PACKAGE_STATUSES = ['planned', 'open', 'review', 'fix', 'closed', 'dropped'] as const;
export type GrovespecPackageStatus = (typeof GROVESPEC_PACKAGE_STATUSES)[number];

/** A work's `Status` line inside a package file — the package skill edits it. */
export const GROVESPEC_WORK_STATUSES = ['Todo', 'In Progress', 'Review', 'Done'] as const;

/** The version kinds `grovespec release add` records (FORMATS.md "Posting work and versions"). */
export const GROVESPEC_RELEASE_KINDS = ['inhouse', 'test', 'service'] as const;

/**
 * config.yaml summary, format 2 — `paths` carries the RESOLVED project-relative
 * values (contract defaults applied on missing/broken/escaping entries).
 */
export interface GrovespecConfigV2 {
  language?: string;
  /** `disposition.ask` verbatim — `decisions` (absent) · `details` · `auto`. */
  ask?: string;
  paths: {
    brief: string;
    tree: string;
    conventions: string;
    /** The spec files — `SPEC-N.md`, the tree's nodes. */
    specs: string;
    ref: string;
    issues: string;
    packages: string;
    review: string;
  };
}

/** One work inside a package file (`### W1 …` + its `- Status:` line). */
export interface GrovespecWorkV2 {
  id: string;
  title: string;
  /** Verbatim — an unknown value is an opaque state. */
  status: string;
}

/** One work package as the runtime reads it (`status --json` `packages[]`). */
export interface GrovespecPackageV2 {
  /** `WP-N`. */
  id: string;
  title: string;
  stage: string;
  /** Verbatim `planned · open · review · fix · closed · dropped` — an unknown value is opaque. */
  status: string;
  /** The implementer model the plan gave it (config `packages:`). */
  model: string;
  /** Member node ids, file order. */
  nodes: string[];
  /** Packages that must be closed first. */
  after: string[];
  works: GrovespecWorkV2[];
  /** Project-relative package file path. */
  filePath: string;
}

/**
 * What waits on a person (`status --json` `decisions[]`): `tree` — the tree
 * gate awaits approval; `start` — a package's start gate; `escalation` — a
 * ruling (an escalated record, a start that only a person can take);
 * `ratify` — a package the machine approved on the cold verdict, which a
 * person may confirm (never blocking). An unknown kind is rendered as text.
 */
export interface GrovespecDecisionV2 {
  kind: string;
  /** `WP-N`, or `tree`. */
  id: string;
  /** The runtime's own sentence (English). */
  text: string;
}

/**
 * `grovespec next`'s own answer in ask mode (`status --json` `next`). `kind`
 * is `tree` · `align` · `package` · `retro` · `plan` when `runnable`, else
 * `waiting` (a ruling only a person makes) · `blocked` (another worktree holds
 * it, or a start waits on something) · `nothing` · `unreadable`. `step` is a
 * package's `start` · `build` · `review` · `fix` · `approve` (`approve` is the
 * machine's own — `skill` null). `lines` is exactly what `next` prints.
 */
export interface GrovespecNextAnswer {
  runnable: boolean;
  kind: string;
  /** `WP-N`, `tree`, or null. */
  target: string | null;
  step: string | null;
  /** The skill that runs it (`grovespec-package` …), or null. */
  skill: string | null;
  /** The package's implementer model, when the skill is `grovespec-package`. */
  model?: string;
  lines: string[];
}

/** One version record — `<paths.review>/release-<kind>-<N>.md` frontmatter. */
export interface GrovespecReleaseV2 {
  /** Verbatim `inhouse` · `test` · `service`. */
  kind: string;
  n: number;
  name: string;
  /** The commit the version is. */
  anchor: string;
  date: string;
  path: string;
}

/** Existence index for the spec documents, format 2. */
export interface GrovespecSpecDocsV2 {
  brief: { exists: boolean; path: string };
  conventions: { exists: boolean; path: string };
  /** `unreadable` = the tree file is there but could not be read (see format 1). */
  tree: { exists: boolean; path: string; unreadable?: true };
  ref: { exists: boolean; path: string; fileCount: number };
  /** `ISSUE-*.md` files under paths.issues — every status (the open ones are `backlog.issues`). */
  issues: { exists: boolean; path: string; fileCount: number };
  packages: { exists: boolean; path: string };
  /** Number of SPEC-*.md files under paths.specs. */
  taskFileCount: number;
}

/** Server-side rollups over the record statuses. */
export interface GrovespecDerivedV2 {
  /** Counts keyed by the record enum — an out-of-enum value is not counted. */
  recordCounts: Record<GrovespecRecordStatus, number>;
  /** `built` over every node. */
  progress: { done: number; total: number };
  nodeCount: number;
  maxDepth: number;
  /** Nodes whose code moved outside the skills (`status --json` `nodes[].drift`). */
  driftIds: string[];
}

/**
 * The runtime's backlog counts (`status --json` `backlog`): `issues` = open
 * issue files; `urgent` = legacy items that can open a milestone; the rest
 * count a project's legacy backlog files until `migrate issues` ran.
 */
export interface GrovespecBacklogV2 {
  issues: number;
  urgent: number;
  total: number;
  followups: number;
  findings: number;
  restructuring: number;
  requests: number;
}

/** The milestone's closing look (`status --json` `retro` + the retro-N.md records). */
export interface GrovespecRetroV2 {
  owed: boolean;
  /** The newest record's number — 0 when there is none (the runtime's `retro.n`). */
  n: number | null;
  /** The newest record's anchor commit. */
  anchor: string | null;
  broken: string | null;
  /** Closed milestones — `paths.review/retro-N.md`, ascending N. */
  records: Array<{ n: number; path: string }>;
}

export interface GrovespecStatusResponseV2 {
  /** The response family discriminator — format 1 carries `'1'` or nothing. */
  format: '2';
  formatVersion: GrovespecFormatVersion;
  config: GrovespecConfigV2;
  /**
   * tree.md merged with each Task's frontmatter — `status` is the RECORD
   * verbatim, `drift` / `package` come from the runtime. Root nodes.
   */
  tree: GrovespecTreeNode[];
  derived: GrovespecDerivedV2;
  packages: GrovespecPackageV2[];
  decisions: GrovespecDecisionV2[];
  /** Null when the runtime could not be asked (`runtimeProblem` says why). */
  next: GrovespecNextAnswer | null;
  /** The tree gate, when it is pending. */
  treeGate: { kind: string; awaitingHuman: boolean; escalated: boolean } | null;
  /** The step running in this checkout (the runtime's step mark), or null. */
  step: { node: string; step: string; since: string } | null;
  /** The open package's stage, else the last closed one's. */
  stage: string | null;
  retro: GrovespecRetroV2;
  hotfixes: GrovespecHotfixState;
  backlog: GrovespecBacklogV2;
  /** True exactly when `next` would answer plan. */
  planDue: boolean;
  /** Package problems the runtime names — `next` stops on them. */
  packageProblems: string[];
  /** Why drift could not be computed, or null. */
  driftProblem: string | null;
  /**
   * Gate records: `WP-N.review.yaml` (`nodeId` = the package id, kind
   * `review`) and `tree.verify.yaml` (kind `tree-verify`). Node records
   * (`SPEC-N.*.yaml` · `TASK-N.*.yaml`) are history in format 2 and are not listed.
   */
  reviews: GrovespecReviewCycle[];
  /** Version records, oldest first. */
  releases: GrovespecReleaseV2[];
  specDocs: GrovespecSpecDocsV2;
  /** Set when `status --json` failed — every field the runtime owns is then empty. */
  runtimeProblem?: string;
  /** Omitted entirely when everything read clean. */
  parseErrors?: GrovespecParseError[];
  /** A newer bundled GroveSpec this project can move onto (Story BS-52); absent when there is none. */
  upgrade?: GrovespecUpgradeOffer;
}

/** Either format's response — the provider answers with the reader of the project's own format. */
export type GrovespecAnyStatusResponse = GrovespecStatusResponse | GrovespecStatusResponseV2;

/** Format 2 (GroveSpec 1.0) — the one discriminator every consumer branches on. */
export function isGrovespecV2(status: GrovespecAnyStatusResponse): status is GrovespecStatusResponseV2 {
  return status.format === '2';
}
