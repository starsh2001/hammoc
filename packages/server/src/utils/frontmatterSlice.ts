/**
 * Where a markdown file's leading `--- ... ---` YAML frontmatter block sits.
 * Shared by the frontmatter patch helper and the secrets policy, which both
 * have to treat that block as YAML and the rest of the file as text.
 */

/**
 * Match a leading `---\n...---\n?` frontmatter block. RU-10.2.2 v2 #16: an
 * empty block (`---\n---`) is tried first so its closing marker is not taken
 * for the start of a longer inner text, and a leading UTF-8 BOM is allowed —
 * missing either made the patch prepend a second block.
 */
export const BOM = '﻿';
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:---|([\s\S]*?)\r?\n---)[ \t]*(?:\r?\n)?/;
const OPENING_RE = /^\uFEFF?---[ \t]*\r?\n/;

export interface FrontmatterSlice {
  /**
   * Inner YAML text (without the `---` markers). The line break before the
   * closing `---` belongs to the marker, so a line break this text ends on is
   * a blank line (or a kept line break of a `|+` value) in the source.
   */
  inner: string;
  /** The BOM the source starts with (kept in front of whatever is emitted). */
  bom: string;
  /**
   * The source text around `inner` — BOM + opening marker line, and the line
   * break + closing marker with whatever follows it on that line — kept as
   * written when the block is rewritten (RU-10.1.1 verify10 #17). `null` for
   * an empty block (`---\n---`), which has no inner text to wrap.
   */
  fences: { open: string; close: string } | null;
  /** Index in `source` after the closing `---\n?` (start of the body). */
  bodyStart: number;
  /** EOL flavor reused when emitting a new block. */
  eol: '\n' | '\r\n';
}

export function findFrontmatter(source: string): FrontmatterSlice | null {
  const match = FRONTMATTER_RE.exec(source);
  if (!match) return null;
  const eol: '\n' | '\r\n' = source.includes('\r\n') ? '\r\n' : '\n';
  const bom = source.startsWith(BOM) ? BOM : '';
  const inner = match[1];
  if (inner === undefined) return { inner: '', bom, fences: null, bodyStart: match[0].length, eol };
  const open = OPENING_RE.exec(source)![0];
  const close = source.slice(open.length + inner.length, match[0].length);
  return { inner, bom, fences: { open, close }, bodyStart: match[0].length, eol };
}
