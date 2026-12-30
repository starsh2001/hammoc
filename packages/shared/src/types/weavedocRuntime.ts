/**
 * WeaveDoc on-demand runtime reads (WeaveDoc 0.12.0, schema 4)
 *
 * The status payload (`weavedocStatus.ts`) is what the dashboard can count from
 * the files plus the runtime's whole-mine judgment (`list --json`). Two reads
 * happen only when the user asks: a search over the current facts (`search
 * --json`, protocol 2) and one card's grounding (`truth evidence --json`, an
 * AUDIT read — a quote is a source line, not a current fact). Both come from
 * Hammoc's BUNDLED WeaveDoc runtime (never the copy inside the project), and
 * never on a poll.
 *
 * The server maps the runtime's protocol-2 JSON to these shapes; a field the
 * runtime adds later stays out until a consumer needs it.
 */

import type { WeavedocTruthJudgment } from './weavedocStatus.js';

/** Why an on-demand runtime read gave no answer. */
export type WeavedocRuntimeRefusal =
  /** The project is not a WeaveDoc project. */
  | 'not-weavedoc'
  /** The mine's version gate is closed (not schema 4 — a v3 mine needs `migrate v4` — or not initialized). */
  | 'not-supported'
  /** A configured location, or a link among the files the runtime reads, leaves the project — the dashboard does not ask. */
  | 'outside-project'
  /**
   * The runtime reads config.yaml's locations line by line and would use other
   * folders than the ones this dashboard shows (a location key outside `paths:`)
   * — its answers would be about files the dashboard does not list.
   */
  | 'config-diverges'
  /** No bundled runtime carries the capability. */
  | 'no-runtime'
  /** An empty or malformed request (query, truth id). */
  | 'invalid-request'
  /** The mine changed while the runtime read it — a packet stitched from two states is never returned. */
  | 'mine-changed'
  /** `.weavedoc-state/conflicts.json` cannot be read — open conflicts are unknown, not zero. */
  | 'conflicts-unreadable'
  /** `.weavedoc-state/currency-review.json` cannot be read — pending re-judgments are unknown. */
  | 'currency-unreadable'
  /** The truth-apply marker cannot be read — which cards are mid-write is unknown. */
  | 'inflight-unreadable'
  /** `truths/verify.md` exists but its `## Adjudications` relations cannot be read. */
  | 'relations-unreadable'
  /** The runtime ran and failed; `message` carries its first line. */
  | 'failed';

export interface WeavedocRuntimeRefused {
  ok: false;
  reason: WeavedocRuntimeRefusal;
  message?: string;
}

/** A judged pair the fact stands in (`truths/verify.md` `## Adjudications`). */
export interface WeavedocFactRelation {
  /** record | bind | scoped */
  verdict: string;
  with: string[];
  /** For `bind`: the tighter card. */
  tighter: string | null;
  issue: string | null;
}

/** A current fact the runtime may answer with (search protocol 2 compact fact). */
export interface WeavedocFact extends WeavedocTruthJudgment {
  id: string;
  claim: string;
  tags: string[];
  provenance: string;
  asOf: string | null;
  assumptions: string[] | null;
  derivedFrom: string[] | null;
  /** The runtime's labels as one string (as_of, derived, adopted …). */
  labels: string;
  /** Adopted full text when the card is `full_text: true`; null otherwise. */
  fullText: string | null;
  relations: WeavedocFactRelation[];
  /** Set on a `related` entry: which returned fact pulled it in, and by what verdict. */
  via?: { verdict: string; with: string };
}

/** A matched card that is NOT an answer (pending / review / blocked …) — a reference only. */
export interface WeavedocFactRef {
  id: string;
  category: string;
  axes?: { V: string; S: string; C: string; W: string };
  blockers: string[];
  conflicts?: string[];
  via?: { verdict: string; with: string };
}

/** An open conflict a result names. */
export interface WeavedocConflictRef {
  id: string;
  targets: string[];
  /** Number of candidate values. */
  candidates: number;
  tags: string[];
  note: string | null;
}

export interface WeavedocSearchResult {
  ok: true;
  query: string;
  /** The authority the facts were judged at. */
  authority: string;
  /** Lane states in the runtime's words (the dashboard never runs an embedding command). */
  lanes: { lexical: string; semantic: string };
  /** Eligible current facts, ranked. */
  facts: WeavedocFact[];
  /** The other side of a returned fact's `record` / `bind` pair — they go with it. */
  related: Array<WeavedocFact | WeavedocFactRef>;
  /** Matched but contested or awaiting re-judgment — never answers. */
  pending: WeavedocFactRef[];
  /** Matched but blocked, unknown, inflight or uncurated — never answers. */
  blocked: WeavedocFactRef[];
  /** Open conflicts with no target card that the query matched (which fact they touch is unknown). */
  unknownScope: WeavedocConflictRef[];
  conflicts: WeavedocConflictRef[];
  /** The reference lists were cut at the runtime's cap. */
  truncated: { pending: boolean; blocked: boolean; unknownScope: boolean };
  counts: {
    cards: number;
    matched: number;
    eligibleMatched: number;
    pendingMatched: number;
    blockedMatched: number;
    unknownScopeMatched: number;
  };
  /** Nothing matched — which is never proof the mine lacks it. */
  noneFound: boolean;
}

export type WeavedocSearchAnswer = WeavedocSearchResult | WeavedocRuntimeRefused;

/** One grounding entry of a card (`truths/evidence/tNNN.json`) with its state now. */
export interface WeavedocEvidenceEntry {
  id: string;
  /** primary | corroborating | … (verbatim). */
  role: string;
  material: string;
  location: string | null;
  /** Heading path the quote sits under, when it could be placed. */
  anchor: string[] | null;
  /** The source line(s), verbatim — an audit view, never an answer. */
  quote: string;
  /** ok | check | broken | retracted (verbatim). */
  state: string;
  reasons: string[];
}

/** `truth evidence <tNNN> --json` — what grounds a fact (audit read). */
export interface WeavedocTruthEvidence {
  ok: true;
  id: string;
  claim: string;
  /** The card's grounding state (S axis) and why. */
  grounding: { state: string; reasons: string[] };
  /** false when the evidence file could not be read whole. */
  readable: boolean;
  entries: WeavedocEvidenceEntry[];
}

export type WeavedocTruthEvidenceAnswer = WeavedocTruthEvidence | WeavedocRuntimeRefused;
