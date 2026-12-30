/**
 * WeaveDoc material rows (WeaveDoc 0.11.0 material-centric dashboard; 0.12.0 schema 4)
 *
 * Sibling of weavedocMine / weavedocArtifacts: pure derivations only, no i18n
 * keys and no Tailwind classes. Every judgment here reads fields the server
 * already parsed — a material's status, its coverage record, the runtime's
 * material-debt list and the cards that cite it — and names WHICH state a row is
 * in; the card decides how that looks.
 *
 * Schema 4 changed what a material is for: it answers nothing by itself (no
 * fragment answers, no answer basis — handoff §1). It grounds cards, and the
 * runtime says which live materials map still owes (`list` summary.materials,
 * carried as `derived.unminedMaterialIds`). What a selected map did not extract
 * is still not a backlog: `selected` is a record of what was asked for, not a
 * partial `full`.
 */

import type { WeavedocMaterial, WeavedocStatus, WeavedocTruth } from '@hammoc/shared';
import { weavedocCanonId } from '@hammoc/shared';

/**
 * Where a material stands in its own life: `unratified` — `collected`, not yet
 * ratified into the extraction pool; `withdrawn` — retracted, it grounds
 * nothing (kept for audit); `live` — everything else.
 */
export type WeavedocMaterialLifecycle = 'live' | 'unratified' | 'withdrawn';

export function materialLifecycle(material: WeavedocMaterial): WeavedocMaterialLifecycle {
  if (material.status === 'retracted') return 'withdrawn';
  if (material.status === 'collected') return 'unratified';
  return 'live';
}

/**
 * The cards grounded on each material — those whose `source` or whose primary
 * citation (`judgment.cite.material`) is that material, keyed by canonical id.
 * A display join, not a census number.
 */
export function truthsByMaterial(truths: readonly WeavedocTruth[]): Map<string, WeavedocTruth[]> {
  const out = new Map<string, WeavedocTruth[]>();
  for (const truth of truths) {
    const ids = new Set(
      [truth.source, truth.judgment?.cite?.material]
        .filter((id): id is string => id !== undefined && id !== '')
        .map((id) => weavedocCanonId(id) ?? id),
    );
    for (const id of ids) {
      const list = out.get(id);
      if (list === undefined) out.set(id, [truth]);
      else list.push(truth);
    }
  }
  return out;
}

/**
 * What the mine has carded from a material, and whether anything is owed.
 *
 *  - `full` / `selected` / `legacy` — its coverage record says so.
 *  - `carded` — cards are grounded on it but no record exists: mapped before
 *    coverage existed (a section or a legacy ruling is owed), or only a correction
 *    review cited it and it was never extracted (extraction is owed) — the runtime
 *    does not tell the two apart (its 0.12.7 status line names both).
 *  - `owed` — the material-debt list names it: map's work.
 *  - `unratified` — `collected`: map does not read it until its batch is ratified.
 *  - `cited` — no record, no card of its own, and not owed: another card's
 *    evidence cites it (the runtime counts evidence, not just the primary source).
 *  - `withdrawn` — retracted: it grounds nothing.
 */
export type WeavedocCurationKind = 'full' | 'selected' | 'legacy' | 'carded' | 'owed' | 'unratified' | 'cited' | 'withdrawn';

export function curationOf(
  material: WeavedocMaterial,
  status: Pick<WeavedocStatus, 'derived'>,
  linked: readonly WeavedocTruth[] | undefined,
): WeavedocCurationKind {
  if (material.status === 'retracted') return 'withdrawn';
  if (material.coverage !== undefined) return material.coverage.mode;
  if ((linked?.length ?? 0) > 0) return 'carded';
  const id = weavedocCanonId(material.id) ?? material.id;
  if (status.derived.unminedMaterialIds.includes(id)) return 'owed';
  return material.status === 'collected' ? 'unratified' : 'cited';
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

/**
 * Origins whose words carry a label of their own wherever a fact grounded on
 * them is read (the runtime's material labels): machine-fetched research, and a
 * conversation or a user answer whose words stay with their speaker.
 */
export const LABELLED_ORIGINS: ReadonlySet<string> = new Set(['research', 'conversation', 'user-answer']);
