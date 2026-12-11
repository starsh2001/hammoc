/**
 * Story 28.5: YAML frontmatter round-trip helper.
 *
 * Slash command files (`.claude/commands/**\/*.md`) are markdown documents with
 * an optional `--- ... ---` YAML frontmatter block at the top. To preserve
 * comments / key order / blank lines inside the frontmatter while leaving the
 * markdown body byte-for-byte intact, we round-trip just the frontmatter slice
 * via `yaml`(eemeli) `parseDocument`.
 *
 * Behaviour:
 *   - File has no frontmatter + patch is empty (all keys absent) → return source
 *     unchanged.
 *   - File has no frontmatter + patch contains keys                → prepend a
 *     fresh `--- ... ---` block.
 *   - File has frontmatter + patch is empty                        → strip the
 *     block entirely (matches AC3.a "all four fields absent ⇒ no frontmatter").
 *   - File has frontmatter + patch sets keys                       → mutate keys
 *     in place, preserving comments / order / blank lines for untouched keys.
 *
 * The body region (everything after the closing `---`) is taken from the source
 * via raw substring slicing so byte-level equality holds — this is asserted by
 * the unit tests with `result.slice(boundary) === source.slice(boundary)`.
 */

import { isDeepStrictEqual } from 'node:util';
import { isScalar, parseDocument, type Document } from 'yaml';
import { HARNESS_ERRORS, type BundleItemDomain, type HarnessStructuredPatchOp } from '@hammoc/shared';
import { applyYamlPatch } from '../../utils/structuredEditor.js';
import { applyPolicyToText, applyPolicyToYamlText, PlaceholderNameRegistry } from '../../utils/applySecretsPolicy.js';
import { BOM, findFrontmatter } from '../../utils/frontmatterSlice.js';

/** How many line breaks `text` ends with. */
function trailingBreaks(text: string): number {
  return /(?:\r?\n)*$/.exec(text)![0].replace(/\r/g, '').length;
}

/**
 * Apply structured ops to a frontmatter block's inner text — the text between
 * the markers without the line break before the closing one (see
 * `FrontmatterSlice.inner`). The editor treats that text as a whole YAML
 * document, and some of its paths end the result on a line break the block
 * did not end on (a whole-document re-render, the first key of an empty map,
 * a new key after an unterminated last line): that one is the closing
 * marker's and is dropped, unless the value it ends reads it as its own
 * (`|+`). A line break the block already ended on is a blank line before the
 * closing marker and stays (RU-10.1.1 verify10 #17).
 *
 * @throws HARNESS_PARSE_ERROR (from the editor) on malformed YAML.
 */
export function applyYamlPatchToFrontmatterBlock(inner: string, ops: HarnessStructuredPatchOp[]): string {
  const patched = applyYamlPatch(inner, ops);
  if (trailingBreaks(patched) <= trailingBreaks(inner)) return patched;
  const trimmed = patched.replace(/\r?\n$/, '');
  return isDeepStrictEqual(parseDocument(trimmed).toJS(), parseDocument(patched).toJS()) ? trimmed : patched;
}

/**
 * The text a Form field shows for top-level key `key` of `doc` (parsed from
 * `block`): a string as it reads, any other value as written in `block` — a
 * YAML number `1.0`, a flow list `[message]` — and `undefined` for an absent
 * or null value. Showing only strings left those fields blank, and a Form
 * save then deleted them (RU-10.1.1 verify22 new-A).
 */
export function frontmatterFieldText(doc: Document, block: string, key: string): string | undefined {
  const node: unknown = doc.get(key, true);
  if (node === undefined || node === null) return undefined;
  if (isScalar(node)) {
    if (node.value === null || node.value === undefined) return undefined;
    if (typeof node.value === 'string') return node.value;
  }
  const range = (node as { range?: [number, number, number] | null }).range;
  return range ? block.slice(range[0], range[1]) : undefined;
}

/** A Form field left blank — absent, null or the empty string. */
function isBlankField(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * `patch` without the keys a Form sent back as the read showed them in
 * `shown` (both blank, or deep-equal). Those keys keep the file's text as
 * written: the read's view of a value (trimmed, joined, spelled) is not the
 * YAML value the editor compares with, so passing them on rewrote or deleted
 * keys the user never touched (RU-10.1.1 verify22 new-A). `shown` undefined
 * (the current frontmatter does not read) drops nothing.
 */
export function withoutUnchangedFormKeys<T extends Record<string, unknown>>(
  patch: T,
  shown: object | undefined,
): Partial<T> {
  if (!shown) return patch;
  const view = shown as Record<string, unknown>;
  const out: Partial<T> = { ...patch };
  for (const key of Object.keys(patch)) {
    const sent = patch[key];
    if ((isBlankField(sent) && isBlankField(view[key])) || isDeepStrictEqual(sent, view[key])) delete out[key];
  }
  return out;
}

function frontmatterIsEmpty(values: Record<string, unknown>): boolean {
  for (const v of Object.values(values)) {
    if (v !== undefined) return false;
  }
  return true;
}

function throwParseError(cause: unknown): never {
  const err = new Error(
    `failed to parse frontmatter: ${(cause as Error)?.message ?? String(cause)}`,
  ) as NodeJS.ErrnoException;
  err.code = HARNESS_ERRORS.HARNESS_PARSE_ERROR.code;
  throw err;
}

/**
 * Apply key-level patches to the YAML frontmatter block of a markdown file.
 * Body markdown is preserved byte-for-byte. Pass `undefined` to delete a key.
 *
 * - When the resulting frontmatter has no keys left, the entire `--- ... ---`
 *   block (including the closing newline) is stripped.
 * - When the source has no frontmatter and `newFrontmatter` carries at least
 *   one defined value, a `--- ... ---` block is prepended with a single
 *   trailing newline before the body.
 *
 * @throws HARNESS_PARSE_ERROR when the existing frontmatter is malformed YAML.
 */
export function applyYamlFrontmatterPatch(
  source: string,
  newFrontmatter: Record<string, unknown>,
): string {
  const slice = findFrontmatter(source);
  const allEmpty = frontmatterIsEmpty(newFrontmatter);
  if (!slice && allEmpty) return source;

  // Key edits go through the structured editor, which rewrites only the pairs
  // whose value changes — untouched keys keep their exact text (RU-10.1.1 verify6 #17).
  const ops = Object.entries(newFrontmatter)
    .filter(([, value]) => slice || value !== undefined)
    .map(([key, value]) => ({ path: [key], value }));
  let yamlText: string;
  let remainingKeys: number;
  try {
    yamlText = applyYamlPatchToFrontmatterBlock(slice?.inner ?? '', ops);
    const contents = parseDocument(yamlText).contents as { items?: unknown[] } | null;
    remainingKeys = contents?.items?.length ?? 0;
  } catch (cause) {
    throwParseError(cause);
  }

  if (!slice) {
    const eol: '\n' | '\r\n' = source.includes('\r\n') ? '\r\n' : '\n';
    const bom = source.startsWith(BOM) ? BOM : '';
    return `${bom}---${eol}${yamlText}${eol}---${eol}${source.slice(bom.length)}`;
  }
  // If the patched document is empty (no top-level keys left), strip the block.
  if (remainingKeys === 0) {
    return slice.bom + source.slice(slice.bodyStart);
  }
  const body = source.slice(slice.bodyStart);
  if (slice.fences) return `${slice.fences.open}${yamlText}${slice.fences.close}${body}`;
  return `${slice.bom}---${slice.eol}${yamlText}${slice.eol}---${slice.eol}${body}`;
}

/**
 * `source` (a command / agent markdown file) with every secret the
 * share-scope guard would find — in the frontmatter block and in the body —
 * rewritten as an `${ENV_REF}` placeholder; one secret value gets one name
 * across the file. The BOM, the `---` markers and every line without a secret
 * keep their bytes. The block takes the shared policy's YAML rule (flow
 * values get quoted, the result must read as the same document); a secret the
 * frontmatter cannot take a reference for safely is left in place (the block
 * as is when `applyPolicyToYamlText` gives up), so the caller's re-scan still
 * finds it (RU-10.1.1 verify24 new-A — the body alone
 * was rewritten, and a frontmatter secret came back as the same block).
 */
export function replaceSecretsWithEnvRefsInMarkdown(
  source: string,
  card: { domain: BundleItemDomain; cardName: string },
): { text: string; replacedCount: number } {
  const names = new PlaceholderNameRegistry();
  // A reference an earlier replacement wrote stands for its own secret.
  for (const m of source.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.reserve(m[1]);
  const input = { policy: 'placeholder' as const, domain: card.domain, cardName: card.cardName, names };
  const replace = (text: string) => {
    const r = applyPolicyToText({ ...input, text });
    return { text: r.text, replacedCount: r.replacedCount };
  };
  const slice = findFrontmatter(source);
  if (!slice) return replace(source);
  let head = source.slice(0, slice.bodyStart);
  let replacedCount = 0;
  if (slice.fences) {
    const block = applyPolicyToYamlText({ ...input, text: slice.inner }) ?? { text: slice.inner, replacedCount: 0 };
    head = `${slice.fences.open}${block.text}${slice.fences.close}`;
    replacedCount += block.replacedCount;
  }
  const body = replace(source.slice(slice.bodyStart));
  return { text: `${head}${body.text}`, replacedCount: replacedCount + body.replacedCount };
}

/**
 * Strip the `--- ... ---` block (if any) and return the remaining body.
 * Convenience helper — used by the service to surface the body separately
 * from frontmatter on the read path. `head` is the text before the body
 * (BOM + block, `''` without a block): a body-only save writes `head` + the
 * new body, so the block is cut where this reading says it ends
 * (RU-10.1.1 v2 #21).
 */
export function splitFrontmatterAndBody(source: string): {
  frontmatterRaw: string | null;
  head: string;
  body: string;
} {
  const slice = findFrontmatter(source);
  if (!slice) return { frontmatterRaw: null, head: '', body: source };
  return { frontmatterRaw: slice.inner, head: source.slice(0, slice.bodyStart), body: source.slice(slice.bodyStart) };
}
