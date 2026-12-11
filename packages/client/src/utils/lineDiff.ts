/**
 * Line-first diff for the Diff viewer (RU-12.2 v2 verify16 #35).
 *
 * @codemirror/merge diffs whole documents character by character. Its default
 * `scanLimit` (500) makes the search give up on any range whose shorter side is over
 * 16,000 characters and report the whole range as ONE change — so an ordinary file with
 * scattered edits (first to last edit spanning a few hundred lines) shows as a single
 * block. Raising the limit only moves that cliff, and an unlimited character search
 * stalls for seconds on large files.
 *
 * A file diff is a line diff (that is also what git counts): every distinct line gets an
 * id, the id sequences are diffed with the same engine — cheap, because they are as long
 * as the line count — and only the changed line blocks, which are small, are refined
 * character by character for the in-line highlights.
 */

import { Change, diff, type DiffConfig } from '@codemirror/merge';
import type { Text } from '@codemirror/state';

// A line id is two code units: a "high" unit from one range and a "low" unit from
// another, both clear of the surrogate range. The engine compares code units, so it may
// match half of an id — but a high unit never equals a low one, so every unchanged run
// it reports starts at the same parity on both sides, and widening each change to whole
// ids keeps the runs between them id-for-id equal.
const HIGH_BASE = 0x4000;
const LOW_BASE = 0x8000;
const ID_BITS = 14;
const LOW_MASK = (1 << ID_BITS) - 1;

// Bounds the line search on wildly different inputs; past it the engine falls back to
// its rough matcher (it does not collapse everything into one change).
const LINE_DIFF_TIMEOUT_MS = 300;
// The per-block character refinement keeps the library's own limit — blocks are small.
const BLOCK_DIFF_CONFIG: DiffConfig = { scanLimit: 500 };

/** Line start offsets of `text`, each line keeping its `\n`, plus the end offset. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] !== text.length) starts.push(text.length);
  return starts;
}

function encodeLines(text: string, starts: number[], ids: Map<string, string>): string {
  const parts: string[] = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    const line = text.slice(starts[i], starts[i + 1]);
    let id = ids.get(line);
    if (id === undefined) {
      const n = ids.size;
      id = String.fromCharCode(HIGH_BASE + (n >> ID_BITS), LOW_BASE + (n & LOW_MASK));
      ids.set(line, id);
    }
    parts.push(id);
  }
  return parts.join('');
}

/** Changed line blocks as [fromA, toA, fromB, toB] line indexes. */
function diffLines(encA: string, encB: string): [number, number, number, number][] {
  const blocks: [number, number, number, number][] = [];
  for (const c of diff(encA, encB, { timeout: LINE_DIFF_TIMEOUT_MS })) {
    const block: [number, number, number, number] = [
      c.fromA >> 1,
      (c.toA + 1) >> 1,
      c.fromB >> 1,
      (c.toB + 1) >> 1,
    ];
    const prev = blocks[blocks.length - 1];
    if (prev && (block[0] <= prev[1] || block[2] <= prev[3])) {
      prev[1] = Math.max(prev[1], block[1]);
      prev[3] = Math.max(prev[3], block[3]);
    } else {
      blocks.push(block);
    }
  }
  return blocks;
}

export function lineFirstDiff(a: string, b: string): readonly Change[] {
  const startsA = lineStarts(a);
  const startsB = lineStarts(b);
  const ids = new Map<string, string>();
  const encA = encodeLines(a, startsA, ids);
  const encB = encodeLines(b, startsB, ids);

  const result: Change[] = [];
  for (const [lineFromA, lineToA, lineFromB, lineToB] of diffLines(encA, encB)) {
    const fromA = startsA[lineFromA];
    const toA = startsA[lineToA];
    const fromB = startsB[lineFromB];
    const toB = startsB[lineToB];
    if (fromA === toA || fromB === toB) {
      result.push(new Change(fromA, toA, fromB, toB));
      continue;
    }
    for (const c of diff(a.slice(fromA, toA), b.slice(fromB, toB), BLOCK_DIFF_CONFIG)) {
      result.push(new Change(fromA + c.fromA, fromA + c.toA, fromB + c.fromB, fromB + c.toB));
    }
  }
  return result;
}

/** `diffConfig` for both Diff layouts. */
export const DIFF_VIEWER_DIFF_CONFIG: DiffConfig = { override: lineFirstDiff };

const endsAtLineStart = (text: string) => text === '' || text.endsWith('\n');

/** `text` with the line breaks a CodeMirror document splits at (`\r\n`, `\r`, `\n`) as `\n`. */
const asDocumentText = (text: string) => text.replace(/\r\n?/g, '\n');

/** The texts the Diff viewer draws and the diff config that marks their changes. */
export interface ShownDiff {
  original: string;
  modified: string;
  diffConfig: DiffConfig;
}

/**
 * The two texts as the Diff viewer shows them (RU-12.2 v2 #45).
 *
 * A CodeMirror document always has a last line: an empty document is one empty line, and
 * a document ending in a newline has an empty line after it. git counts neither as a
 * line. The merge library widens every change to whole lines on both sides, so when the
 * last change reaches the end of both texts and only one ends without a newline, it pulls
 * the other side's empty last line into the chunk — the inline layout draws it as a blank
 * deleted line (a new file shows one above its content), the side-by-side layout paints
 * it, and a deleted file gets a blank added line. The widened chunk can also swallow an
 * unchanged line between the last change and the one before it.
 *
 * When that last change is a pure addition or removal of the text after the final
 * newline — empty on the side that ends at a line start — the newline-less side gets the
 * missing newline, so both ends sit at a line start and nothing is widened. When the
 * final newline is itself part of the change (`a\nb\n` → `a\nb`, `x` → `x\n`), the texts
 * stay as they are: that blank line is the only mark of the change, and git counts that
 * line as changed too.
 *
 * The added newline is for display only, so the diff is never recomputed on the lined-up
 * texts (RU-12.2 v2 verify29 · verify30): the changes are those of the texts as given —
 * where the newline-less last line is a line of its own that pairs with no other line,
 * as git sees it — with the last change stretched over the added newline. Re-diffing the
 * lined-up texts could re-pair lines (`a\nb\n` → `a\n\nb` would lose its dropped final
 * newline), and judging the lined-up result against the chunks of the texts as given is
 * no better, since those chunks are the widened ones this function exists to avoid.
 *
 * Everything is computed on the texts the layouts actually diff (RU-12.2 v2 verify31): a
 * CodeMirror document splits its text at line breaks and hands the diff the lines joined
 * with `\n`, so the texts are given the same line breaks first. Otherwise a CRLF anywhere
 * makes the diff the layouts ask for differ from the lined-up texts, and they get re-diffed.
 */
export function alignTrailingNewlines(givenOriginal: string, givenModified: string): ShownDiff {
  const original = asDocumentText(givenOriginal);
  const modified = asDocumentText(givenModified);
  const given: ShownDiff = { original, modified, diffConfig: DIFF_VIEWER_DIFF_CONFIG };
  const originalAtStart = endsAtLineStart(original);
  if (originalAtStart === endsAtLineStart(modified)) return given;
  const changes = lineFirstDiff(original, modified);
  const last = changes[changes.length - 1];
  if (!last || last.toA !== original.length || last.toB !== modified.length) return given;
  if (originalAtStart ? last.fromA !== last.toA : last.fromB !== last.toB) return given;
  const shownOriginal = originalAtStart ? original : `${original}\n`;
  const shownModified = originalAtStart ? `${modified}\n` : modified;
  const shownChanges = [
    ...changes.slice(0, -1),
    new Change(last.fromA, shownOriginal.length, last.fromB, shownModified.length),
  ];
  return {
    original: shownOriginal,
    modified: shownModified,
    diffConfig: {
      // A fresh array each call: the library adjusts the returned list in place. Any other
      // texts (a re-diff of an edited range) take the ordinary line-first diff.
      override: (a, b) => (a === shownOriginal && b === shownModified ? shownChanges.slice() : lineFirstDiff(a, b)),
    },
  };
}

/**
 * First and last line number a chunk side marks as changed, or null when it marks none.
 *
 * A document's last line is empty when it ends with a newline (or is empty) — that is the
 * end of the previous line, not a line of its own, and git does not count it (RU-12.2 v2
 * #28). A range that reaches it stops at the line before.
 */
export function changedLineSpan(doc: Text, from: number, to: number, end: number): [number, number] | null {
  if (to <= from) return null;
  const first = doc.lineAt(from).number;
  let last = doc.lineAt(end).number;
  if (last === doc.lines && doc.line(last).length === 0) last--;
  return last < first ? null : [first, last];
}
