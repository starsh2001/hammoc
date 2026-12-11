/**
 * WeaveDoc material rows (WeaveDoc 0.11.0 — the material-centric dashboard)
 *
 * Sibling of weavedocMine / weavedocArtifacts: pure derivations only, no i18n
 * keys and no Tailwind classes. Every judgment here reads fields the server
 * already parsed — a material's status, answer basis, coverage record and the
 * cards that cite it — and names WHICH state a row is in; the card decides how
 * that looks.
 *
 * Three rules from the 0.11.0 contract shape every function here:
 *  - A material that answers from its own lines (`answer_basis: fragments`) is
 *    complete with zero cards. Cards are made only for what a document or a
 *    correction needs, so "no cards" is never owed work for it.
 *  - What a selected map did not extract is not a backlog: `selected` is a
 *    record of what was asked for, not a partial `full`.
 *  - A material with no `answer_basis` answers through its cards — every
 *    material older than the field — so for it "no cards and no record" still
 *    means extraction is owed.
 */

import type { WeavedocMaterial, WeavedocStatus, WeavedocTruth } from '@hammoc/shared';
import { weavedocCanonId } from '@hammoc/shared';

/**
 * Whether a search can find the material's lines now. Fragments are cut from
 * `converted.md` at search time, so a readable copy IS readiness — there is no
 * "fragmented" step to record. A `collected` material is searchable but not yet
 * ratified into the extraction pool; a retracted one is withheld (audit only).
 */
export type WeavedocSearchReadiness = 'searchable' | 'unratified' | 'withheld';

export function searchReadiness(material: WeavedocMaterial): WeavedocSearchReadiness {
  if (material.status === 'retracted') return 'withheld';
  if (material.status === 'collected') return 'unratified';
  return 'searchable';
}

/** The cards that lean on one material, by axis — a display join, not a census number. */
export interface WeavedocMaterialTruths {
  /** Cards extracted from it (`source`). */
  extracted: WeavedocTruth[];
  /** Cards it independently confirms (`corroborated_by`). */
  corroborating: WeavedocTruth[];
}

export function truthsByMaterial(truths: readonly WeavedocTruth[]): Map<string, WeavedocMaterialTruths> {
  const out = new Map<string, WeavedocMaterialTruths>();
  const slot = (id: string): WeavedocMaterialTruths => {
    const key = weavedocCanonId(id) ?? id;
    let entry = out.get(key);
    if (entry === undefined) {
      entry = { extracted: [], corroborating: [] };
      out.set(key, entry);
    }
    return entry;
  };
  for (const truth of truths) {
    if (truth.source !== undefined) slot(truth.source).extracted.push(truth);
    for (const material of new Set(truth.corroboratedBy ?? [])) slot(material).corroborating.push(truth);
  }
  return out;
}

/**
 * What the mine has carded from a material, and whether anything is owed.
 *
 *  - `full` / `selected` / `legacy` — its coverage record says so.
 *  - `carded` — cards cite it but no record exists (mapped before coverage
 *    existed): not extraction work.
 *  - `not-needed` — answers from its own lines and holds no cards: normal.
 *  - `owed` — answers through cards, holds none, has no record: map's work.
 *  - `unratified` — `collected`: map does not read it until its batch is ratified.
 *  - `withdrawn` — retracted: it grounds nothing.
 */
export type WeavedocCurationKind = 'full' | 'selected' | 'legacy' | 'carded' | 'not-needed' | 'owed' | 'unratified' | 'withdrawn';

export function curationOf(
  material: WeavedocMaterial,
  status: Pick<WeavedocStatus, 'derived'>,
  linked: WeavedocMaterialTruths | undefined,
): WeavedocCurationKind {
  if (material.status === 'retracted') return 'withdrawn';
  if (material.coverage !== undefined) return material.coverage.mode;
  const id = weavedocCanonId(material.id) ?? material.id;
  const cards = (linked?.extracted.length ?? 0) + (linked?.corroborating.length ?? 0);
  if (cards > 0) return 'carded';
  if (material.answerBasis === 'fragments') return 'not-needed';
  if (status.derived.unminedMaterialIds.includes(id)) return 'owed';
  return material.status === 'collected' ? 'unratified' : 'owed';
}

/**
 * Names of the originals moved into the material folder, for the row; undefined
 * when there are none. Only `originals` answers this: `source_path` says where the
 * material came from, and for a material with no original file (a conversation, a
 * user answer, an earlier document) it holds a handle — a date, the question
 * answered, a document id — not a file name. An absent `originals` (pre-0.11.0
 * server) reads as empty, as the detail reads it.
 */
export function originalName(material: WeavedocMaterial): string | undefined {
  return material.originals?.length ? material.originals.join(', ') : undefined;
}

/** Project-relative path of an original intake moved into the material folder. */
export function originalPath(material: WeavedocMaterial, name: string): string {
  return `${material.filePath.replace(/\/converted\.md$/, '')}/${name}`;
}

/** Inbox entry path — `config.paths.inbox` arrives resolved, so the client only joins. */
export function inboxPath(status: Pick<WeavedocStatus, 'config'>, name: string): string {
  return `${status.config.paths.inbox}/${name}`;
}
