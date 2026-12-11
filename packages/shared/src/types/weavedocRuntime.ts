/**
 * WeaveDoc on-demand runtime reads (WeaveDoc 0.11.0)
 *
 * The status payload (`weavedocStatus.ts`) is what the dashboard can count from
 * the files. Two things it cannot: a search over cards AND the materials' own
 * lines, and a material's fragments with their current effect. Fragments are
 * computed, never stored — the runtime cuts `converted.md` along its own
 * structure every time it searches — so both come from Hammoc's BUNDLED
 * WeaveDoc runtime (never the copy inside the project), read when the user asks
 * and never on a poll.
 *
 * The server maps the runtime's protocol-1 JSON to these shapes; a field the
 * runtime adds later stays out until a consumer needs it.
 */

import type { WeavedocAnswerBasis, WeavedocCorrection } from './weavedocStatus.js';

/** Why an on-demand runtime read gave no answer. */
export type WeavedocRuntimeRefusal =
  /** The project is not a WeaveDoc project. */
  | 'not-weavedoc'
  /** The mine's version gate is closed (not schema v3, or not initialized). */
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
  /** An empty or malformed request (query, material id). */
  | 'invalid-request'
  /** The mine changed twice while the search read it — a packet stitched from two states is never returned. */
  | 'mine-changed'
  /**
   * `.weavedoc-state/conflicts.json` is missing, unreadable or refused by its
   * parser — open conflicts are unknown, not zero, so the search returns nothing
   * rather than a packet that could answer with one side of a disagreement.
   */
  | 'conflicts-unreadable'
  /** The runtime ran and failed; `message` carries its first line. */
  | 'failed';

export interface WeavedocRuntimeRefused {
  ok: false;
  reason: WeavedocRuntimeRefusal;
  message?: string;
}

/** What one fragment may do as evidence now — the runtime's current-effect reader, never a score. */
export interface WeavedocFragmentEffect {
  /** May ground a current-fact answer now. */
  mayAnswer: boolean;
  /** The runtime's own labels, verbatim — the reasons behind `mayAnswer`. */
  labels: string[];
  /** Spans a user ruling put out of force inside this fragment, with the user's words. */
  displaced: Array<{ key: string; text: string; by: string | null; said: string }>;
  /** Materials whose `corrects:` put this fragment's section out of force. */
  correctedBy: string[];
  /** A `corrects:` reference on this material could not be resolved to one section. */
  needsCheck: boolean;
}

interface WeavedocFragmentBase {
  /** Citation form `mNNN@<rev8>:L<a>[-<b>]#<fhash8>` — what an answer cites. */
  cite: string;
  /** Heading path the fragment sits under. */
  path: string[];
  /** text | table | table-row | code | note | machine-note */
  kind: string;
  /** Physical line range in `converted.md` (display only — rev and hash resolve a citation). */
  lines: [number, number];
  /** The exact lines — verbatim, never rewritten. */
  quote: string;
  /** A table row's header rows (context, never part of the quote). */
  tableHeader: string | null;
  /** Carries a `[기계 제안값]` mark — machine-proposed, ratified by the user. */
  machineProposed: boolean;
  effect: WeavedocFragmentEffect;
  /** Cards of the same material whose verbatim body this fragment holds (or is held by). */
  cards: string[];
}

/** One fragment of a material, cut from its `converted.md` as it is now. */
export interface WeavedocMaterialFragment extends WeavedocFragmentBase {
  /** false for `> [note]` / `> [machine-note]` blocks — context, never evidence. */
  evidence: boolean;
}

export interface WeavedocMaterialFragments {
  ok: true;
  material: string;
  /** The material revision the cut is of (status line and CR excluded). */
  rev: string;
  fragments: WeavedocMaterialFragment[];
  /** Displacements on this material whose fragment changed or moved. */
  pending: Array<{ key: string; reason: string }>;
  /** `corrects:` references from other materials that name this one. */
  corrections: Array<Pick<WeavedocCorrection, 'by' | 'section' | 'scope'>>;
  /**
   * false when the rulings in `truths/verify.md` could not be read whole, or a
   * ruling line does not parse (current-effect.mjs `effectsKnown`) — a
   * displacement may exist that no one can apply, so no fragment answers.
   */
  effectsKnown: boolean;
}

export type WeavedocMaterialFragmentsAnswer = WeavedocMaterialFragments | WeavedocRuntimeRefused;

/** A fragment in a search packet, with the material facts an answer must carry beside it. */
export interface WeavedocSearchFragment extends WeavedocFragmentBase {
  material: {
    id: string;
    title: string;
    origin: string;
    status: string;
    stage: string;
    dated: string;
    answerBasis: WeavedocAnswerBasis;
    /** The material's conversion verification in the runtime's words (`verified (digest-bound)`, `unverified`, …). */
    conversion: string;
  };
  /** The runtime's material labels, verbatim (plan stage, machine-fetched, conversation, conversion state). */
  labels: string[];
  /** Open conflicts naming this fragment. */
  conflicts: string[];
  /** The same text in another place — another source, listed, never folded away. */
  sameTextElsewhere: string[];
  /** Notes under the same heading — context, never a fact. */
  notes: Array<{ kind: string; text: string }>;
}

/** A card in a search packet — the canonical current. */
export interface WeavedocSearchTruth {
  id: string;
  claim: string;
  source: string;
  location: string;
  tags: string[];
  /** The card's labels as `pull` prints them (as_of, derived, adopted, plan stage, retracted source). */
  labels: string;
  /** In the runtime's words (`verified (digest-bound)`, `unverified`, `stale (changed since verified)`, …). */
  verification: string;
  /** The verbatim body (the runtime cuts a long one at 600 characters). */
  body: string;
  conflicts: string[];
  /** `## Adjudications` lines naming the card, verbatim. */
  adjudications: string[];
  /** Listed by a link, not by its own rank: a returned fragment quotes it, or it is the other side of a `[record]`. */
  linked: boolean;
  /** The card a `[record]` ruling pairs this one with, when that is why it is listed (rule 5: the other side comes along). */
  recordWith: string | null;
}

export interface WeavedocSearchResult {
  ok: true;
  query: string;
  /** What ran: lexical always; the semantic lane's state (the dashboard never runs an embedding command). */
  lanes: { lexical: string; semantic: string };
  corpus: { materials: number; fragments: number; cards: number; withheldRetractedFragments: number };
  truths: WeavedocSearchTruth[];
  fragments: WeavedocSearchFragment[];
  /**
   * The rulings as the runtime's current-effect reader found them. `known:
   * false` — not read whole, or a line that does not parse — means every
   * fragment is `mayAnswer: false`: a displacement may exist that no one can apply.
   */
  effects: { known: boolean; malformedLines: number[]; outsideSection: number[] };
  /** Every open conflict a result names, each side with its source and verbatim quote — an answer shows both. */
  conflicts: Array<{ id: string; candidates: Array<{ claim: string; source: string; location: string | null; quote: string | null }> }>;
  pendingDisplacements: Array<{ key: string; material: string; reason: string }>;
  /** Nothing found — which is never proof the mine lacks it. */
  noneFound: boolean;
}

export type WeavedocSearchAnswer = WeavedocSearchResult | WeavedocRuntimeRefused;
