/**
 * GroveSpec methodology status types (Epic 42, Story 42.1)
 *
 * Response payload family for the GroveSpec side of the unified
 * methodology-status endpoint — the wire shape is
 * `MethodologyStatusEnvelope<GrovespecStatusResponse>`. Sibling of
 * `bmadStatus.ts`. Shapes mirror the on-disk artifacts fixed by the GroveSpec
 * format contract (FORMATS.md / schema): `tree.md` structure merged with
 * `tasks/TASK-N.md` frontmatter, review-cycle state under `paths.review`, a
 * spec/backlog document index, and server-side derived rollups. The provider
 * never throws — every malformed input degrades into `parseErrors` inside a
 * still-complete response.
 */

import type { GrovespecUpgradeOffer } from './grovespecUpgrade.js';

/**
 * Format 1 — what GroveSpec 0.x wrote, and what this file's types read: the raw
 * spelling of `.grovespec/config.yaml` top-level `version:` (upstream FORMAT
 * constant). The reader contract is FORMATS.md "The format version"
 * (GroveSpec 0.26.0). A pre-versioning install (no `version:` line) reads as
 * format 1.
 */
export const GROVESPEC_FORMAT_VERSION = '1';

/**
 * Every format this dashboard reads, oldest first — format 2 is GroveSpec 1.0
 * (`grovespecStatusV2.ts`). Each project is read by the bundled runtime of its
 * own format: Hammoc keeps the newest bundle of every format a release shipped.
 */
export const GROVESPEC_FORMAT_VERSIONS = ['1', '2'] as const;
export type GrovespecFormat = (typeof GROVESPEC_FORMAT_VERSIONS)[number];

/**
 * Format-version gate outcome (FORMATS.md "The format version") — content
 * parsing is skipped on 'mismatch' and 'ambiguous'. Single declaration site by
 * contract (config.yaml, top level, exactly once), so unlike WeaveDoc there is
 * no "two records disagree" axis — its place is taken by the duplicate-key
 * refusal ('ambiguous').
 */
export interface GrovespecFormatVersion {
  /**
   * 'supported' — the declared format matches this parser (also the no-config
   * pre-init case: nothing on disk claims the formats, and the empty dashboard
   * is the honest render); 'pre-versioning' — config.yaml exists without a
   * `version:` line, read as format 1 per contract (an advisory, never a
   * migration case); 'mismatch' — a different format was declared, contents
   * were not parsed; 'ambiguous' — top-level `version:` appears more than
   * once, refused without picking one, contents were not parsed.
   */
  state: 'supported' | 'pre-versioning' | 'mismatch' | 'ambiguous';
  /**
   * The declared value in the upstream `topValue` spelling (first `version:`
   * line, inline comment stripped, trimmed — so `"1"` stays quoted and is a
   * mismatch, exactly as the runtime reads it). Null when there is no
   * config.yaml or no `version:` line.
   */
  declared: string | null;
}

/** GroveSpec 7-state node lifecycle (FORMATS.md / schema contract). */
export const GROVESPEC_NODE_STATUSES = [
  'sketch',
  'draft',
  'approved',
  'implemented',
  'reviewed',
  'fixed',
  'done',
] as const;
export type GrovespecNodeStatus = (typeof GROVESPEC_NODE_STATUSES)[number];

/** Node role — whether the node has children (skeleton) or is a leaf (feature). */
export const GROVESPEC_NODE_ROLES = ['skeleton', 'feature'] as const;
export type GrovespecNodeRole = (typeof GROVESPEC_NODE_ROLES)[number];

/**
 * config.yaml summary — `paths` carries the RESOLVED project-relative values
 * (contract defaults applied on missing/broken/escaping entries), so the client
 * never re-interprets locations itself.
 */
export interface GrovespecConfig {
  language?: string;
  paths: {
    brief: string;
    tree: string;
    conventions: string;
    tasks: string;
    ref: string;
    findings: string;
    restructuring: string;
    review: string;
  };
}

/** tree.md structure node merged with its tasks/TASK-N.md frontmatter. */
export interface GrovespecTreeNode {
  id: string;
  /** Frontmatter `name` — falls back to the id when the task file is absent/broken. */
  name: string;
  /** Frontmatter `role` — undefined when absent or outside skeleton|feature. */
  role?: GrovespecNodeRole;
  /**
   * Verbatim frontmatter `status` — an out-of-enum value is an OPAQUE state
   * per the additive-tolerance rule (FORMATS.md "The format version"): kept
   * verbatim for display, excluded from derived rollups, never a parseError —
   * a later same-format release may add enum values.
   */
  status?: string;
  /**
   * Frontmatter `origin` — `'mapped'` marks a node surveyed from existing code
   * (brownfield adoption). The schema's only origin value this parser
   * interprets; an unknown value is dropped silently (additive tolerance).
   * Upstream keys the survey fidelity gate and the greenfield/brownfield
   * distinction off this field.
   */
  origin?: 'mapped';
  /**
   * Only the same-line inline form is read (`blocked_by: [TASK-2, TASK-3]`) and
   * only `TASK-N` tokens are dependencies — upstream's fmValue + blockedIds
   * contract. Block-style lists and non-TASK tokens are surfaced via
   * parseErrors and contribute nothing here.
   */
  blockedBy: string[];
  tdd?: boolean;
  tddSkipReason?: string;
  /** Project-relative tasks/TASK-N.md path (undefined when the task file is absent). */
  filePath?: string;
  /**
   * Format 2 only (the runtime's `nodes[].drift`): the node's code moved outside
   * the skills, and the next plan aligns it.
   */
  drift?: boolean;
  /**
   * Format 2 only (the runtime's `nodes[].package`): the open package holding
   * the node, else the first planned one, else null.
   */
  package?: string | null;
  children: GrovespecTreeNode[];
}

/** One `.grovespec/review/*.yaml` file = one cold-review cycle. */
export interface GrovespecReviewCycle {
  /** Node id — `'tree'` for the decomposition cycle (tree.verify.yaml). */
  nodeId: string;
  kind: 'tree-verify' | 'verify' | 'review';
  round?: number;
  maxRounds?: number;
  consecutivePasses?: number;
  /** Verbatim: 'in-progress' | 'passed' | 'escalated'. */
  status?: string;
  /**
   * Verbatim: 'pending' | 'human' | 'machine'. Upstream's gate-binding model
   * (2026-08): a passed cycle is first SEALED with `approved_by: pending` — a
   * verdict exists, nobody has decided on it — and `grovespec approve` stamps
   * `human`/`machine`. Absent = a legacy record from before the model, and the
   * two gate families read absence differently: the TREE gate keeps its
   * pre-field meaning (open), while a NODE cycle without the field binds
   * nothing — it is neither awaiting a decision nor approvable (upstream
   * humanWaits requires the literal 'pending').
   */
  approvedBy?: string;
  /** Explicit question of a reopened tree cycle; runtime topValue spelling. */
  treeEvidenceMode?: 'fidelity' | 'decomposition';
  /**
   * One entry per authored `open_issues` item — the length always matches the
   * yaml list, whatever shape the items take, because the COUNT decides confirm
   * gate vs `grovespec-fix` (Story BS-15). An item written as a bare string
   * lands in `what`; an item in neither shape is an empty entry and is reported
   * through `parseErrors` (QA-BS15-2). GroveSpec 0.13 replaced the graded
   * `severity` field with a fixed-handling `category`; `severity` survives here
   * so pre-0.13 records (readable on decided cycles per upstream) still render.
   */
  openIssues: Array<{ category?: string; severity?: string; where?: string; what?: string }>;
  /** Same length contract as `openIssues`; a bare string lands in `issue`. */
  adjudications: Array<{ issue?: string; verdict?: string; reason?: string }>;
  /**
   * Length of the authored `followups` list — deferred work the cycle parked
   * for a later planning pass. Present only when the yaml carries a list; the
   * COUNT is the signal (plan #N is due when finished trees still carry
   * followups), so item shapes are never destructured.
   */
  followupsCount?: number;
  /**
   * `review` kind only (Story BS-43): the `reviewed_commit` the last terminal pass
   * sealed, in the runtime topValue spelling (raw line, never YAML-decoded — a
   * digit-only sha stays a string). On an in-progress/escalated cycle this is
   * the PREVIOUS cycle's seal (reopen keeps it as the next diff base).
   */
  reviewedCommit?: string;
  /**
   * `verify` kind only: the record carries a draft reopen's
   * `reopened_spec_digest` mark (runtime topValue spelling). Whether the draft
   * still goes to grow is `derived.growNeededIds`.
   */
  reopenedSpec?: true;
  /**
   * `review` kind only: the `last_test` block `grovespec test` writes — only the
   * fields that parsed with the right type. `exit` is the recorded exit code (a
   * signal-killed run is recorded as 1, so non-zero means "failed or
   * interrupted"); `commit` is the HEAD the run happened on.
   */
  lastTest?: { command?: string; exit?: number; when?: string; commit?: string };
  /** Project-relative path of this record file. Always emitted by the server. */
  recordPath?: string;
  /** `review` kind only: project-relative `<id>.test.log` path when the log exists. */
  testLogPath?: string;
}

/**
 * Why the review evidence could not resolve the reviewed target (Story BS-43).
 * One reason per answer — the first failing check, in the runtime's own order
 * (record → seal value → repository → shallow → canonical id → ancestry).
 */
export type GrovespecEvidenceReason =
  /**
   * The id is not one the project's format reviews: a `TASK-N` node in format 1,
   * a `WP-N` work package in format 2 (node records are history there).
   */
  | 'invalid-node'
  /** The project's format gate is closed (a format no reader here reads, or `version:` twice). */
  | 'not-grovespec'
  /** No `<id>.review.yaml` record. */
  | 'no-record'
  /** Format 2: no `start WP-N:` commit before the reviewed commit — the cycle has no start. */
  | 'no-start'
  /** The record carries no `reviewed_commit`. */
  | 'no-reviewed-commit'
  /** `reviewed_commit` resolves but is not the canonical full id (a moving name). */
  | 'not-canonical'
  /** `reviewed_commit` cannot be resolved in this repository. */
  | 'not-found'
  /** `reviewed_commit` is not an ancestor of HEAD (another line of history). */
  | 'not-ancestor'
  /** git itself says this is not a repository. */
  | 'not-repo'
  /** A shallow clone — history is cut, so the answers cannot be trusted. */
  | 'shallow'
  /** git is missing, failing, or timed out. */
  | 'git-unavailable'
  /** The bundled GroveSpec runtime could not be loaded. */
  | 'runtime-unavailable';

/** One file named by git — repo-root-relative plus its project-relative form. */
export interface GrovespecEvidenceFile {
  /** Path as git prints it (repository-root-relative). */
  repoPath: string;
  /** Project-relative path; null when outside the project (nested project's parent repo). */
  path: string | null;
}

/**
 * On-demand review evidence for one node's code-review cycle (Story BS-43) —
 * `GET /api/projects/:projectSlug/grovespec/review-evidence/:nodeId`. Always
 * served with 200: every expected failure is a `reason`, never an HTTP error.
 * Read-only: nothing here writes a file or runs a test.
 */
export interface GrovespecReviewEvidence {
  /** The reviewed target — a `TASK-N` node (format 1) or a `WP-N` package (format 2). */
  nodeId: string;
  /** null = the reviewed target resolved; otherwise why it did not. */
  reason: GrovespecEvidenceReason | null;
  /**
   * Format 2 only: the package's members (its file's `nodes:`) — whose `TASK-N:`
   * commits after the `start WP-N:` commit are the cycle the review read.
   */
  members?: string[];
  /** Format 2 only: the `start WP-N:` commit the cycle counts from (when found). */
  start?: { commit: string; subject: string };
  /** Verbatim cycle status (`in-progress` · `passed` · `escalated` · …). */
  cycleStatus?: string;
  reviewedCommit?: string;
  /**
   * The cycle is in-progress/escalated while `reviewed_commit` is set — that
   * value is the previous cycle's seal, not the target of the running review.
   */
  previousCycleSeal: boolean;
  /** Resolved target commit (only when `reason` is null). */
  target?: { commit: string; subject: string; authoredAt: string };
  /**
   * Format 1: commits reachable from the target whose subject starts with
   * `TASK-N: `, and the union of files they touched (review-dir files
   * excluded) — several review cycles may be mixed, so this is NOT the exact
   * diff of the reviewed cycle. Format 2: the members' `TASK-N: ` commits
   * between the `start WP-N:` commit and the target (plus the hotfixes an
   * `align` commit there tied to a member) — the cycle the review read, with
   * the review, issue and package files held out as `grovespec diff` holds them.
   */
  scope?: { commits: Array<{ commit: string; subject: string }>; files: GrovespecEvidenceFile[] };
  /**
   * Relation to the current tree: commits since the target, whether any
   * uncommitted change exists (review-dir files excluded), and the scope files
   * changed by either. The node's own task file is left out of `changedFiles` —
   * its status bookkeeping is gate state the review/approve steps rewrite.
   */
  current?: { commitsSince: number; dirty: boolean; changedFiles: GrovespecEvidenceFile[] };
  /** Current HEAD, read independently of the target checks; null when unreadable. */
  head: string | null;
  /** Test-run record; null only when there is no record file at all. */
  test: {
    lastTest?: GrovespecReviewCycle['lastTest'];
    logPath?: string;
    /**
     * Run commit vs the reviewed target: null when there is no `last_test`;
     * 'no-run-commit' when the run's commit is not recorded; 'unsealed' on a
     * previous-cycle seal; 'no-target' when no `reviewed_commit` exists;
     * 'target-unresolved' when the target was refused (`reason` says why);
     * 'run-unresolved' when the run's commit is not a canonical full id.
     */
    versusTarget: 'same' | 'different' | 'no-run-commit' | 'no-target' | 'unsealed' | 'target-unresolved' | 'run-unresolved' | null;
    /**
     * Run commit vs HEAD — null when either side is unknown; 'run-unresolved'
     * when the run's commit is not a canonical full id.
     */
    versusHead: 'same' | 'different' | 'run-unresolved' | null;
  } | null;
}

/** Server-side derived rollups (Story 42.1 AC3). */
export interface GrovespecDerived {
  /**
   * Counts keyed by the fixed 7-state enum — out-of-enum (opaque) values are
   * NOT counted, so a total below nodeCount is itself the signal that opaque
   * states exist.
   */
  statusCounts: Record<GrovespecNodeStatus, number>;
  progress: { done: number; total: number };
  nodeCount: number;
  /** Maximum tree depth — root = depth 1. */
  maxDepth: number;
  /**
   * Actionable nodes: (root, or parent status === 'done') AND every blocked_by
   * target done AND own status ≠ 'done' — document (DFS pre-)order. Out-of-enum
   * statuses are conservatively neither done nor actionable.
   */
  actionableIds: string[];
  /**
   * Nodes at status === 'reviewed' whose `review` cycle is SEALED —
   * `status: passed` + `approved_by: pending` AND the record carries the seal
   * evidence fields (upstream humanWaits' review arm). Since GroveSpec 0.18 a seal is NOT by itself a human wait: a clean
   * one is the driver's `approve` step in every mode, and only one still
   * listing open issues waits on a human — the client judges that split
   * (`getGrovespecSealedGate`). A cycle that is in-progress, missing, legacy
   * (no approved_by), or already decided is not here: the node's next step is
   * another review round, and it stays in `actionableIds`.
   */
  confirmGateIds: string[];
  /**
   * Nodes at status === 'reviewed' whose `review` cycle carries open issues
   * and is not sealed awaiting the human — the next action is `grovespec-fix`.
   * Optional in the type so pre-existing `GrovespecDerived` literals keep
   * compiling; the server always emits it (possibly empty), consumers read it
   * with `?? []`. Mutually exclusive with `confirmGateIds` and `escalated`.
   */
  fixNeededIds?: string[];
  /**
   * Drafts reopened to change what they do (`reopened_spec_digest` on the
   * verify record) that the shipped runtime still routes to grow — upstream
   * needsGrow, answered by `status --json` because it reads git. Absent = no
   * reopened draft needs grow.
   */
  growNeededIds?: string[];
  /**
   * Reopened drafts whose next step could not be asked of the runtime (the
   * reason is in parseErrors): neither grow nor verify is offered for them.
   */
  stepUnknownIds?: string[];
  /** Review cycles at status === 'escalated'. */
  escalated: Array<{ nodeId: string; kind: GrovespecReviewCycle['kind'] }>;
  /**
   * Cycles sealed `status: passed` + `approved_by: pending` AND carrying the
   * seal evidence fields for their kind — a verdict exists and nobody has
   * taken it yet (gate-binding model). This list is the only seal judgment:
   * consumers never re-derive it from a record's two fields (a pending record
   * without the evidence is not sealed — `approve` refuses it). `'tree'` entries are
   * the human-only tree gate; a clean node `verify`/`review` entry is taken by
   * the driver as `approved_by: machine` in either mode (0.18). Optional in the type
   * (pre-existing literals keep compiling); the server always emits it,
   * consumers read it with `?? []` (fixNeededIds idiom).
   */
  pendingApprovals?: Array<{ nodeId: string; kind: GrovespecReviewCycle['kind'] }>;
  /**
   * Cycles carrying `approved_by: machine` — gates an auto run took that stay
   * "unratified" until a human runs `grovespec ratify`. Same optional-in-type /
   * always-emitted contract as `pendingApprovals`.
   */
  machineApprovedCount?: number;
  /**
   * Sum of `followupsCount` across all review cycles — the parked-work backlog
   * that makes plan #N due once every node is done. Same optional-in-type /
   * always-emitted contract as `pendingApprovals`.
   */
  followupsTotal?: number;
}

/** Existence index for the spec / backlog documents (Story 42.1 AC5). */
export interface GrovespecSpecDocs {
  brief: { exists: boolean; path: string };
  conventions: { exists: boolean; path: string };
  /**
   * `unreadable` = the tree file is there but could not be read (an I/O error
   * other than ENOENT, or a location refused by the config check) — the reason
   * is in parseErrors. An unreadable tree is not an absent one: nothing may be
   * scaffolded over it.
   */
  tree: { exists: boolean; path: string; unreadable?: true };
  /** `fileCount` counts files under the ref/ directory (recursive). */
  ref: { exists: boolean; path: string; fileCount: number };
  /**
   * Brownfield backlog — created only when non-empty, so absence is normal.
   * `openItemCount` counts unchecked `- [ ]` items (upstream backlogItemCount):
   * a fully checked-off file exists but carries no parked work. Optional in the
   * type (pre-existing literals keep compiling); the server always emits it,
   * consumers read it with `?? 0`.
   */
  findings: { exists: boolean; path: string; openItemCount?: number };
  restructuring: { exists: boolean; path: string; openItemCount?: number };
  /** Number of TASK-*.md files under paths.tasks. */
  taskFileCount: number;
}

/** One surfaced partial-parse failure (the provider never throws). */
export interface GrovespecParseError {
  /** `runtime` · `issues` · `releases` are format 2's (the runtime run, the issue and version records). */
  source:
    | 'config' | 'tree' | 'task' | 'review' | 'consistency' | 'candidates' | 'waits' | 'hotfixes' | 'packages'
    | 'runtime' | 'issues' | 'releases';
  /** Project-relative file path (or logical target). */
  file: string;
  message: string;
}

/** One candidate/origin pair, read with GroveSpec's runtime ledger contract. */
export interface GrovespecRecheckCandidate {
  node: string;
  from: string;
  need: string;
  declared: string;
  closed: string;
  verdict: string;
}

/**
 * Recheck obligations are separate from node lifecycle: a candidate keeps done.
 * Entries preserve ledger order. Armed means the origin's raw runtime status is
 * done; waiting includes missing origins. Empty includes a fully closed ledger.
 */
export interface GrovespecRecheckState {
  state: 'absent' | 'empty' | 'waiting' | 'armed' | 'broken';
  path: string;
  open: GrovespecRecheckCandidate[];
  armed: GrovespecRecheckCandidate[];
  waiting: GrovespecRecheckCandidate[];
  broken: string | null;
  /**
   * The runtime refuses next BEFORE recheck when waits.yaml is unreadable.
   * Only this scheduling guard is exposed, not the wait scheduler. Always
   * emitted by the server; optional for older response/fixture compatibility.
   */
  waitProblems?: string[];
}

/**
 * Milestone state — a milestone is plan → every node done → retro, closed by a
 * `paths.review/retro-N.md` record (FORMATS.md "retro-N.md"). `records` lists
 * the closed milestones (ascending N). `owed`/`broken` are upstream retroOwed's
 * verdict and are computed ONLY when every node is done — the one state where
 * `next` asks it (a retro is owed when TASK- work landed since the newest
 * record's anchor); elsewhere they stay false/null.
 */
export interface GrovespecMilestoneState {
  records: Array<{ n: number; path: string }>;
  owed: boolean;
  /** The owed-state could not be computed (git failed, unreadable anchor). */
  broken: string | null;
}

/**
 * Hotfix commits still owing their alignment (GroveSpec 0.29.0) — `status
 * --json` `hotfixes`, a question of git history only. `next` routes `align`
 * ahead of node work while `owed` is non-empty.
 */
export interface GrovespecHotfixState {
  /** Oldest first: the full sha and the commit subject (`hotfix: …`). */
  owed: Array<{ commit: string; subject: string }>;
  /** Whether a hotfix is owed cannot be read (git failed) — `next` stops on it. */
  broken: string | null;
}

/** One work package (GroveSpec 0.30.0) — `.grovespec/packages.yaml` as the runtime reads it. */
export interface GrovespecWorkPackage {
  /** `WP-N`. */
  id: string;
  /** The implementer model the plan gave it (config `packages:`). */
  model: string;
  /** Member node ids, ledger order. */
  nodes: string[];
  /** Not dropped, not closed, and a member is not done yet. */
  open: boolean;
}

/** The work-package ledger (GroveSpec 0.30.0). */
export interface GrovespecPackageState {
  /** `.grovespec/packages.yaml`. */
  path: string;
  /** Ledger problems the runtime names — `next` stops on any of them. */
  problems: string[];
  list: GrovespecWorkPackage[];
}

export interface GrovespecStatusResponse {
  /**
   * The response family discriminator: format 1 says `'1'` (older payloads say
   * nothing — read as format 1); format 2 is `GrovespecStatusResponseV2`. A
   * closed format gate answers with this shape too, carrying no format.
   */
  format?: '1';
  /**
   * Format-version gate verdict — on 'mismatch'/'ambiguous' everything below
   * `config` is the empty skeleton (contents were not parsed). Optional in the
   * type so pre-existing literals keep compiling; the server always emits it,
   * consumers treat absence as 'supported' (fixNeededIds idiom).
   */
  formatVersion?: GrovespecFormatVersion;
  config: GrovespecConfig;
  /**
   * Root nodes — a well-formed project has exactly one (the parser is lenient
   * and returns a forest; 2+ roots are surfaced via parseErrors).
   */
  tree: GrovespecTreeNode[];
  derived: GrovespecDerived;
  reviews: GrovespecReviewCycle[];
  specDocs: GrovespecSpecDocs;
  /**
   * Always emitted for parsed format-1 projects; omitted when the format gate
   * prevented reading artifacts. Older responses may omit it as well.
   */
  recheck?: GrovespecRecheckState;
  /** Same emission contract as `recheck`. */
  milestone?: GrovespecMilestoneState;
  /** Same emission contract as `recheck`; no history read yet = nothing owed. */
  hotfixes?: GrovespecHotfixState;
  /** Emitted only when the project keeps a package ledger. */
  packages?: GrovespecPackageState;
  /** Omitted entirely when every artifact parsed clean (BMad gateParseErrors idiom). */
  parseErrors?: GrovespecParseError[];
  /** A newer bundled GroveSpec this project can move onto (Story BS-52); absent when there is none. */
  upgrade?: GrovespecUpgradeOffer;
}
