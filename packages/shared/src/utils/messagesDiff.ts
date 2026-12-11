/**
 * Story 57.2: turn-end messages diff — one splice between two canonical arrays.
 *
 * The server computes it (previously sent canonical → this turn's canonical);
 * the client applies it to the canonical it last received. Both sides share the
 * same equality so "apply(prev, compute(prev, next))" is element-wise equal to
 * `next` — the equivalence the turn-end diff path is held to.
 *
 * Pure: neither function mutates its inputs. Untouched elements of the applied
 * result are the base objects themselves (render reference stability).
 */

import type { HistoryMessage } from '../types/history.js';

/** One contiguous replacement: base[0, start) + insert + base[start + deleteCount, end). */
export interface MessagesSplice {
  start: number;
  deleteCount: number;
  insert: HistoryMessage[];
}

/** A splice bound to the canonical editions it goes from and to. */
export interface MessagesDiff extends MessagesSplice {
  fromEdition: number;
  toEdition: number;
}

/**
 * Wire equality: true when both values serialize to the same JSON value.
 * Deep over arrays and plain objects; key order is irrelevant and a key whose
 * value is `undefined` equals a missing key (JSON.stringify drops both).
 */
export function wireEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aArray = Array.isArray(a);
  if (aArray !== Array.isArray(b)) return false;
  if (aArray) {
    const bArr = b as unknown[];
    if (a.length !== bArr.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!wireEqual(a[i], bArr[i])) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  let aDefined = 0;
  for (const key in aRec) {
    if (!Object.prototype.hasOwnProperty.call(aRec, key) || aRec[key] === undefined) continue;
    aDefined++;
    if (!wireEqual(aRec[key], bRec[key])) return false;
  }
  let bDefined = 0;
  for (const key in bRec) {
    if (Object.prototype.hasOwnProperty.call(bRec, key) && bRec[key] !== undefined) bDefined++;
  }
  return aDefined === bDefined;
}

/** Message equality used by both the diff and the client's full-replace no-op check. */
export function messagesEqual(a: HistoryMessage, b: HistoryMessage): boolean {
  return wireEqual(a, b);
}

/**
 * Strip the common head and tail (by messagesEqual) and return the single
 * remaining range as a splice. The tail is capped at "shorter length − head"
 * so the two common ranges never overlap. No change → an empty splice.
 */
export function computeMessagesDiff(prev: HistoryMessage[], next: HistoryMessage[]): MessagesSplice {
  const shorter = Math.min(prev.length, next.length);
  let head = 0;
  while (head < shorter && messagesEqual(prev[head], next[head])) head++;
  let tail = 0;
  const tailCap = shorter - head;
  while (
    tail < tailCap
    && messagesEqual(prev[prev.length - 1 - tail], next[next.length - 1 - tail])
  ) {
    tail++;
  }
  return {
    start: head,
    deleteCount: prev.length - head - tail,
    insert: next.slice(head, next.length - tail),
  };
}

/** Apply a splice to `base` and return a new array; `base` is left untouched. */
export function applyMessagesDiff(base: HistoryMessage[], splice: MessagesSplice): HistoryMessage[] {
  return [
    ...base.slice(0, splice.start),
    ...splice.insert,
    ...base.slice(splice.start + splice.deleteCount),
  ];
}
