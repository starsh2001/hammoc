/**
 * WeaveDoc methodology status types (Epic 45, Story 45.1)
 *
 * Response payload family for the WeaveDoc side of the unified
 * methodology-status endpoint — the wire shape is
 * `MethodologyStatusEnvelope<WeavedocStatus>`. Sibling of `bmadStatus.ts` and
 * `grovespecStatus.ts`. Shapes mirror the on-disk artifacts fixed by the
 * WeaveDoc schema-v3 contract (FORMATS.md / schema / PARSER-MODEL.md): stateless
 * truth cards, the machine-owned state under `.weavedoc-state/`, the three
 * out-of-card ledgers (verify · intake · changelog), materials, documents, and
 * server-side derived rollups. The provider never throws — every malformed input
 * degrades into `parseErrors` inside a still-complete response.
 *
 * The one artifact family that does NOT degrade to "empty" is `.weavedoc-state`:
 * "zero open conflicts" is an active claim that a mine may ship, so an unreadable
 * store reads as UNKNOWN and never as zero.
 */

/** The WeaveDoc artifact schema version this parser reads. */
export const WEAVEDOC_SCHEMA_VERSION = 3;

export const WEAVEDOC_PROVENANCES = ['stated', 'adopted', 'derived'] as const;
export const WEAVEDOC_MATERIAL_ORIGINS = [
  'file',
  'user-answer',
  'prior-doc',
  'conversation',
  'research',
] as const;
export const WEAVEDOC_MATERIAL_STATUSES = [
  'collected',
  'converted',
  'verified',
  'used',
  'retracted',
] as const;
export const WEAVEDOC_DOC_STATUSES = ['planned', 'drafting', 'reviewing', 'done', 'stale'] as const;
/**
 * What a material may ANSWER with (WeaveDoc 0.11.0, frontmatter `answer_basis`).
 * `fragments` — its own lines may ground an answer (subject to the current
 * effect: retraction, `corrects`, `[displaced]`). `truths` — it answers only
 * through its cards; its lines are discovery and audit. Absent reads `truths`:
 * every material older than the field answers that way, because nothing on disk
 * records which of its lines a past ruling already rejected.
 */
export const WEAVEDOC_ANSWER_BASES = ['fragments', 'truths'] as const;
export type WeavedocAnswerBasis = (typeof WEAVEDOC_ANSWER_BASES)[number];
export const WEAVEDOC_GAP_KINDS = ['declared', 'reference', 'enumeration', 'symmetry'] as const;
export const WEAVEDOC_HQ_OWNERSHIPS = ['user-only', 'recommended', 'machine'] as const;

/**
 * Version-gate outcome — content parsing is skipped unless the state is 'supported'.
 * 'uninitialized' is a project whose runtime is installed but where `weavedoc init`
 * has not run yet: project.md and config.yaml are both absent, so there is no mine.
 */
export interface WeavedocMineVersion {
  state: 'supported' | 'migration-required' | 'unsupported' | 'unknown' | 'uninitialized';
  /** project.md `version` — null when absent or not an integer. */
  projectVersion: number | null;
  /** .weavedoc/config.yaml `version` — null when absent or not an integer. */
  configVersion: number | null;
  /** WeaveDoc diagnostic code (only codes the FORMATS table defines). */
  code?: 'VER-DISAGREE' | 'VER-FUTURE' | 'VER-V1-BRIDGE' | 'VER-V2-UPGRADE' | 'VER-NOT-INT';
}

/**
 * config.yaml summary — `paths` carries the RESOLVED project-relative values
 * (contract defaults applied on missing/broken/escaping entries, trailing slash
 * removed), so the client never re-interprets locations itself.
 */
export interface WeavedocConfig {
  language?: string;
  paths: { inbox: string; materials: string; truths: string; documents: string };
}

/** verify-ledger winning row compared against the unit's current digest (scope's rules). */
export type WeavedocVerification = 'verified' | 'stale' | 'failed' | 'legacy-unbound' | 'unrecorded';

/**
 * The winning intake-ledger row's declaration.
 *
 * No row · no ledger file · a void ledger (unreadable/headless) · a malformed row
 * · a declaration outside the vocabulary all fold into 'undeclared' — the
 * conservative direction the contract chose, and there is no third "unknown"
 * value (the unknown/zero distinction belongs to `.weavedoc-state` alone). The
 * reason rides in `parseErrors`. These five PARTITION the live materials, so
 * `derived.intake` sums to `derived.counts.materials`.
 */
export type WeavedocIntake = 'declared' | 'anchored' | 'no-source' | 'legacy-unbound' | 'undeclared';

export interface WeavedocTruth {
  id: string;
  claim: string;
  /** Source material id (mNNN) — undefined when absent/unusable (+ parseError). */
  source?: string;
  location?: string;
  tags: string[];
  /** Verbatim: 'stated' | 'adopted' | 'derived' | an out-of-enum value. Unset reads as 'stated'. */
  provenance: string;
  derivedFrom?: string[];
  assumptions?: string[];
  asOf?: string;
  corroboratedBy?: string[];
  /** The verbatim quoted body — newlines preserved, never trimmed or rewritten. */
  body: string;
  /** Project-relative path. */
  filePath: string;
  /** Display-only heuristic (AC6) — never an input to a derived judgment. */
  fullText: boolean;
  verification: WeavedocVerification;
}

export interface WeavedocMaterial {
  id: string;
  title?: string;
  /** Verbatim. */
  origin?: string;
  role?: string;
  topics: string[];
  format?: string;
  sourcePath?: string;
  added?: string;
  dated?: string;
  /** Verbatim — 'retracted' invalidates everything grounded on this material. */
  status?: string;
  /** A 'plan' material carries an implicit "not confirmed as executed" caveat. */
  stage?: string;
  corrects?: string[];
  summary?: string;
  filePath: string;
  /**
   * LIVE MATERIALS ONLY. A retracted material is carried in `materials[]` as an
   * invalidation signal but is classified by neither ledger, so it keeps the
   * default `'undeclared'` — the absence of a reading, not a reading of absence.
   * Read this field only when `status !== 'retracted'`.
   */
  intake: WeavedocIntake;
  /** LIVE MATERIALS ONLY — same scope as `intake`: on a retracted material `'unrecorded'` is the default, not a verdict. */
  verification: WeavedocVerification;
  /**
   * What the material answers with. Absent `answer_basis` and a word outside the
   * vocabulary both read `truths` — the closed direction the runtime takes; the
   * unknown word also rides in `parseErrors` (MAT-ENUM). Absent from an older
   * (pre-0.11.0) server — read that as `truths` too.
   */
  answerBasis?: WeavedocAnswerBasis;
  /**
   * The originals intake moved into the folder (`source.*`), names only. Empty
   * when the material has none (a conversation, a user answer) or the folder
   * could not be listed — `sourcePath` still says where it came from. Absent
   * from an older (pre-0.11.0) server — read as empty.
   */
  originals?: string[];
  /** The `truths/coverage.md` record naming this material; absent = none. */
  coverage?: WeavedocMaterialCoverage;
}

/**
 * A material's record in `truths/coverage.md` — map's extraction ledger.
 *
 * `full`: a `## m<id>` section with no `- mode:` line or `- mode: full` (every
 * section written before 0.11.0 reads full). `selected`: map extracted only the
 * facts it was asked for (a document's facts, a correction) — never full
 * extraction, and never a change to the material's answer basis. `legacy`: the
 * id leads a `## legacy` bullet — the user ruled the material exempt.
 */
export interface WeavedocMaterialCoverage {
  mode: 'full' | 'selected' | 'legacy';
  /**
   * The record's own lines verbatim — what was carded and what was skipped, in
   * map's words (a legacy record: its bullet). The `- mode:` line is not
   * repeated; `mode` already says it.
   */
  lines: string[];
}

/**
 * One `[displaced]` line in `truths/verify.md` `## Adjudications`, as the
 * bundled runtime's `weavedoc effects --json` reads it now (WeaveDoc 0.11.0).
 * A user ruling that put one quoted span of a material out of force.
 */
export interface WeavedocDisplacement {
  key: string;
  /**
   * `in-force` — the span answers nothing. `pending` — the fragment changed or
   * moved, so every fragment under that heading answers nothing until the user
   * rebinds or releases it (DISPLACED-PENDING). `released` / `rebound` — history.
   */
  state: 'in-force' | 'pending' | 'released' | 'rebound';
  material: string;
  /** The line's `mNNN §location [↔ tNNN]` lead, verbatim. */
  sides: string;
  date: string;
  /** Why a pending line is pending, in the runtime's words. */
  reason?: string;
  /** The card now carrying the current value, when the ruling named one. */
  by?: string;
}

/** A material's `corrects:` reference as the runtime resolves it against its target's headings. */
export interface WeavedocCorrection {
  target: string;
  by: string;
  section: string;
  /**
   * `section` — exactly one heading subtree of the target is out of force.
   * `needs-check` — the reference matched no heading, several, or named no
   * section: the target answers nothing until someone looks (never read as a
   * whole-material retraction).
   */
  scope: 'section' | 'needs-check';
}

/**
 * What rulings and corrections put out of force now. Computed by the bundled
 * runtime (`weavedoc effects --json`) — the dashboard never re-derives it, since
 * telling a pending displacement from one in force means cutting fragments the
 * runtime's way.
 */
export interface WeavedocEffects {
  /**
   * `none` — nothing on disk carries an effect a reader must compute (no
   * displaced/released line; no `corrects:` in a mine with fragments-basis
   * materials), so the runtime was not run. `ok` — it answered. `unknown` — it
   * could not be read (`parseErrors` says why): never read as "nothing pending".
   */
  state: 'none' | 'ok' | 'unknown';
  displaced: WeavedocDisplacement[];
  corrections: WeavedocCorrection[];
  /** Line numbers in `## Adjudications` the runtime cannot parse (ADJ-EFFECT-MALFORMED). */
  malformedLines: number[];
}

/**
 * Trigger C — material changes since the last `weavedoc propagate` (0.11.0), as
 * the bundled runtime's `propagate --check --json` reports them. A new material
 * that answers from its own lines creates no card, so without this record every
 * document would drift in silence.
 */
export interface WeavedocPropagation {
  /**
   * `not-applicable` — no documents, or a card-only mine with no record (the
   * card triggers cover it; the runtime's own rule). `ok` — computed.
   * `unknown` — it could not be computed (`parseErrors` says why).
   */
  state: 'not-applicable' | 'ok' | 'unknown';
  /** A propagation run is owed (the runtime's `status` lists it under map). */
  owed: boolean;
  /** No `.weavedoc-state/propagation.json` yet. */
  recordAbsent: boolean;
  /** Material ids changed since the last propagation; `(no record)` when there is none. */
  changes: string[];
  /** Documents a run would mark stale, in re-review order, with the runtime's reason. */
  documents: Array<{ docId: string; certain: boolean; reason: string }>;
}

export interface WeavedocConflictCandidate {
  claim: string;
  /** Material id (mNNN). */
  source: string;
  location?: string;
  quote?: string;
  tags?: string[];
  note?: string;
}

export interface WeavedocConflict {
  id: string;
  /** The cards this disagreement covers. `[]` = undecided (legal, blocks shipping). */
  targets: string[];
  candidates: WeavedocConflictCandidate[];
  created?: string;
  note?: string;
}

export interface WeavedocMachineState {
  /** fail-closed: on 'unknown' the open-conflict count is UNKNOWN, not zero. */
  conflictsState: 'ok' | 'unknown';
  conflicts: WeavedocConflict[];
  /** Whether id-sequences.json exists and parses (its numbers are not displayed). */
  idSequencesPresent: boolean;
}

/**
 * One counted `- added|superseded|edited|removed:` bullet — the payload after
 * the colon, verbatim. `superseded` is a legal line kind read from MIGRATED
 * logs only (schema `changelog.line.kinds`; new writes never produce it).
 */
export interface WeavedocChangelogEntry {
  kind: 'added' | 'superseded' | 'edited' | 'removed';
  /** Verbatim bullet text (typically `tNNN …` prose) — what the review reads. */
  text: string;
}

export interface WeavedocChangelogBlock {
  /** The `## ` heading's date. */
  date: string;
  /** The full heading text (free prose after the date included). */
  heading: string;
  added: number;
  edited: number;
  removed: number;
  /**
   * Migrated-log lines only — optional in the type (pre-existing literals keep
   * compiling); the server always emits it, consumers read it with `?? 0`.
   */
  superseded?: number;
  /**
   * EXACTLY the counted bullets, in file order — the same matches the three
   * counters above were incremented on, so an expanded list can never disagree
   * with the counts printed in its own header. Uncounted lines (prose,
   * continuations, `confirmed:` markers) are absent here BECAUSE they are
   * absent from the counts; widening one side without the other breaks that
   * invariant.
   */
  entries: WeavedocChangelogEntry[];
}

export interface WeavedocChangelog {
  exists: boolean;
  /** Date of the last *dated* `- confirmed:` marker; null = every block is unconfirmed. */
  lastConfirmed: string | null;
  /** Blocks after the last confirmation — the delta the human review step renders. */
  unconfirmedBlocks: WeavedocChangelogBlock[];
  /**
   * Whether the project's own runtime still HAS that review step. WeaveDoc 0.9.0
   * retired it (verify no longer renders the delta, and nothing writes a
   * `confirmed:` marker any more), so for a `.weavedoc/VERSION` of 0.9.0 or later
   * the server reports 'retired' with no unconfirmed blocks — `lastConfirmed`
   * stays, as history. Absent = 'tracked': the skeleton a refused or
   * uninitialized mine gets, and literals predating the field.
   */
  confirmation?: 'tracked' | 'retired';
}

export interface WeavedocHumanQueueEntry {
  /** 'open' | 'ruled' | anything else (verbatim). */
  state: string;
  ownership?: (typeof WEAVEDOC_HQ_OWNERSHIPS)[number];
  /** The entry line plus folded continuations (display text). */
  text: string;
  /**
   * Waiting but in no ownership bucket — an `[open]` entry with no valid
   * ownership tag, or any entry whose state is not exactly `open` or `ruled`
   * (the bundled `weavedoc status` untagged bucket). Surfaced separately, never dropped.
   */
  untagged: boolean;
  /**
   * The state bracket holds a word outside `open`/`ruled` (`[resolved]`,
   * `[ open ]`) — the entry the bundled `weavedoc validate` rejects (HQ-STATE).
   * Absent when the state slot is a declared word, blank, a placeholder or missing.
   */
  undeclaredState?: true;
  /**
   * Where the entry lives when NOT in `truths/verify.md` — upstream's Human
   * queue ledger spans verify.md plus every `documents/<d>/review.md` (a
   * document review's escalations park there), and `weavedoc status` sums them
   * all. Absent = the verify.md queue.
   */
  file?: string;
}

export interface WeavedocVerifyState {
  exists: boolean;
  /**
   * Verbatim: passed|failed|escalated|stale|in-progress|not-run. `not-run`
   * (0.11.0) is the file `weavedoc displace` creates to record a ruling before
   * any verify ran — round 0, no `verified_at`, and it attests nothing.
   */
  status?: string;
  round?: number;
  /**
   * The repeat loop's clean-round count. Absent for a 0.9.0+ runtime: its verify
   * is one pass that neither writes nor reads the field, and an older file keeps
   * the value only as history.
   */
  consecutivePasses?: number;
  verifiedAt?: string;
  humanQueue: WeavedocHumanQueueEntry[];
}

export interface WeavedocQuestion {
  /** Verbatim: open|proposed|answered, or an unrecognized value. */
  status: string;
  text: string;
  /** open|proposed. */
  waiting: boolean;
  /** No tag · outside the enum · an indented orphan with no column-0 parent. */
  unrecognized: boolean;
}

export interface WeavedocGap {
  section: 'open' | 'accepted';
  kind?: (typeof WEAVEDOC_GAP_KINDS)[number];
  conf?: 'high' | 'med' | 'low';
  text: string;
  /**
   * A bullet with NO readable kind slot (missing/blank bracket) — not a gap,
   * an unroutable record. A slot holding a word OUTSIDE the vocabulary is NOT
   * malformed (upstream countsAsGap: "an unknown kind is a typo in a gap
   * somebody filed"): it counts as an open gap with `kind` absent, and the
   * typo is surfaced via parseErrors.
   */
  malformed: boolean;
}

export interface WeavedocDocument {
  docId: string;
  docType?: string;
  /** Verbatim: planned|drafting|reviewing|done|stale. */
  status?: string;
  citedTruths: string[];
  scopeTags: string[];
  /** The settled output shape on disk. */
  outputMode: 'single' | 'multi' | 'none';
  planPath: string;
  /**
   * plan.md `stale_reason` (0.11.0) — why propagation marked the document for
   * re-review, `<date> <reason>` joined with ` · ` when it was marked again.
   */
  staleReason?: string;
}

export interface WeavedocProjectMeta {
  exists: boolean;
  roles: string[];
  requiredTags: string[];
}

export interface WeavedocCatalogRow {
  id: string;
  title?: string;
  role?: string;
  origin?: string;
  status?: string;
}

export interface WeavedocDerived {
  counts: {
    truths: number;
    tags: number;
    materials: number;
    documents: number;
    fullText: number;
    verifiedBound: number;
    /**
     * Live materials answering from their own fragments — census's
     * `answer basis` line; `materials - fragmentsBasis` answer through cards only.
     * Absent from an older (pre-0.11.0) server.
     */
    fragmentsBasis?: number;
  };
  /**
   * Coverage records by extraction mode, census's split: `## m<id>` records of
   * live materials, `selected` = only the facts asked for. Legacy exemptions are
   * in neither. Absent from an older (pre-0.11.0) server.
   */
  coverage?: { full: number; selected: number };
  openItems: {
    /** null = conflicts.json is UNKNOWN (never disguised as zero). */
    conflicts: number | null;
    questions: number;
    questionsUnrecognized: number;
    /** Valid `# Open` gaps minus conf:low — the CLI headline number. */
    gaps: number;
    /** The conf:low share (weak signals). `gaps + gapsLowConf` = all valid `# Open` gaps. */
    gapsLowConf: number;
    /** Bullets whose kind slot is unreadable — not gaps, unroutable records. */
    gapsMalformed: number;
    humanQueueOpen: { userOnly: number; recommended: number; machine: number; untagged: number };
    unconfirmedDeltaBlocks: number;
    staleDocuments: number;
    /**
     * Displacements whose fragment changed or moved — their section answers
     * nothing until the user rebinds or releases them. null = effects unknown.
     * Absent from an older (pre-0.11.0) server, which reads no effects.
     */
    pendingDisplacements?: number | null;
    /**
     * `corrects:` references on fragments-basis targets whose section matched no
     * heading or several — the target answers nothing until someone looks.
     * null = effects unknown. Absent from an older (pre-0.11.0) server.
     */
    correctionsToCheck?: number | null;
    /** A propagation run is owed. null = it could not be computed. Absent from an older (pre-0.11.0) server. */
    propagationOwed?: boolean | null;
  };
  verification: {
    truths: Record<WeavedocVerification, number>;
    materials: Record<WeavedocVerification, number>;
  };
  /** 'adopted' + 'derived' = the priority re-verify set. */
  provenance: Record<string, number>;
  intake: Record<WeavedocIntake, number>;
  tagFrequency: Array<{ tag: string; count: number }>;
  truthsBySource: Array<{ materialId: string; count: number }>;
  /**
   * Live materials map still owes: no `## m<id>` record in `truths/coverage.md`,
   * no `## legacy` exemption, AND no truth citing them (`source` or
   * `corroborated_by`). Coverage is the mine's own "extraction done" ledger
   * (what `weavedoc census` counts) — a material can finish with zero cards
   * (re-grounded elsewhere, value rejected by a ruling, skipped with a reason),
   * and only coverage says so. Citations stay as a fallback for materials
   * mapped before coverage existed, which map will not re-mine either.
   * Retracted materials are already out (livePopulation). Sorted. This is the
   * "waiting work" signal behind the map offer, so the card never invites
   * extraction a clean mine does not owe.
   *
   * A fragments-basis material is never here (0.11.0, census `unmapped`): it
   * answers from its own lines, and cards are made only for what a document or
   * a correction needs — see `answerableMaterialIds`.
   */
  unminedMaterialIds: string[];
  /**
   * Live fragments-basis materials with no coverage record and no citing card —
   * census's "answerable from fragments, no cards". Normal, not owed work.
   * Absent from an older (pre-0.11.0) server.
   */
  answerableMaterialIds?: string[];
  /**
   * The "conflict-involved" lens: every open conflict's `targets[]` UNION the
   * cards whose `source` is one of its candidates' materials, deduped and sorted.
   * The material axis is there because `targets: []` (undecided) is a normal
   * state, so targets alone would leave the lens empty; it casts wide on purpose
   * (display-only, false positives allowed).
   */
  conflictInvolvedTruthIds: string[];
}

export interface WeavedocParseError {
  source:
    | 'config'
    | 'project'
    | 'truth'
    | 'material'
    | 'catalog'
    | 'state'
    | 'ledger'
    | 'changelog'
    | 'coverage'
    | 'verify'
    | 'questions'
    | 'gaps'
    | 'document'
    | 'inbox'
    /** The bundled runtime could not answer a question only it computes (effects, propagation). */
    | 'runtime';
  /** Project-relative file path (or logical target). */
  file: string;
  message: string;
  /** Only codes from the FORMATS "Diagnostic codes" table — never invented. */
  code?: string;
  /**
   * How loudly this reads on screen.
   *
   * `'error'` — the reader could not use an artifact, so the status around it is
   * incomplete. `'notice'` — the read SUCCEEDED and the mine is sound; a record
   * was deliberately not absorbed as evidence, and the user is told which one.
   *
   * Absent reads as `'error'`, so every diagnostic that does not opt in keeps
   * exactly the weight it had. The distinction exists because a rule working as
   * designed was rendering as "this file is broken" on mines that are fine.
   *
   * There is no third level for "harmless": if a state needs no action AND
   * offers none, it is not reported at all. A notice still has to earn the
   * user's attention — it says either "here is what this costs you" or "here is
   * what to run"; anything that says neither is noise that teaches people to
   * skim past the notices that do matter.
   */
  severity?: 'error' | 'notice';
}

export interface WeavedocStatus {
  mineVersion: WeavedocMineVersion;
  config: WeavedocConfig;
  project: WeavedocProjectMeta;
  truths: WeavedocTruth[];
  materials: WeavedocMaterial[];
  /**
   * Originals waiting in `paths.inbox` — not converted yet. Top-level names,
   * dot-names skipped, as `weavedoc status` counts its gather queue.
   *
   * `inbox` · `effects` · `propagation`, like every WeaveDoc 0.11.0 field marked
   * so, are absent from an older server — a client built after them meets one
   * until that server restarts. Read absent as the empty value: no originals
   * waiting · effects `none` · propagation `not-applicable`.
   */
  inbox?: string[];
  effects?: WeavedocEffects;
  propagation?: WeavedocPropagation;
  catalog: { exists: boolean; rows: WeavedocCatalogRow[] };
  documents: WeavedocDocument[];
  machineState: WeavedocMachineState;
  changelog: WeavedocChangelog;
  verify: WeavedocVerifyState;
  questions: WeavedocQuestion[];
  gaps: WeavedocGap[];
  derived: WeavedocDerived;
  /** Omitted entirely when every artifact parsed clean (BMad gateParseErrors idiom). */
  parseErrors?: WeavedocParseError[];
}
