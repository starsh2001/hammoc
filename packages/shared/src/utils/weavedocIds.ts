/**
 * WeaveDoc id spelling (moved from the server's weavedocLedger for RU-04.2.2 v2 #13 — the
 * overview's catalog cross-check compares ids too, and must agree with the server on which
 * spellings are one id).
 */

/**
 * The single spelling of "how a number is spelled as an id" — `t5` and `t005`
 * are one id, canonicalised as TEXT (parseInt rounds above 2^53 and would key a
 * row to a different unit). Returns null for anything that is not a t/m id.
 */
export function weavedocCanonId(value: string): string | null {
  if (typeof value !== 'string' || value === '') return null;
  const prefix = value[0];
  if (prefix !== 't' && prefix !== 'm') return null;
  const digits = value.slice(1);
  if (digits === '' || /[^0-9]/.test(digits)) return null;
  return prefix + digits.replace(/^0+(?=[0-9])/, '').padStart(3, '0');
}
