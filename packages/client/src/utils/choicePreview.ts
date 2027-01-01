/**
 * How an AskUserQuestion option preview is drawn.
 *
 * The SDK tells the model the preview is "rendered as markdown in a monospace
 * box" and is used for ASCII mockups, code snippets, diagrams and config
 * examples. Plain markdown would wreck the mockups — CommonMark strips each
 * line's leading indentation and folds single line breaks — so a preview whose
 * layout lives in its columns is shown verbatim, and everything else goes
 * through markdown (code fences get highlighting, lists and emphasis render).
 *
 * - `markdown`: has a fenced code block, or reads as prose / a plain list.
 * - `verbatim`: no fence, and some line carries column layout — box-drawing
 *   characters, a `+---+` / `| a |` border, aligned runs of spaces, or an
 *   indented line that is not a list item.
 */
export type ChoicePreviewMode = 'markdown' | 'verbatim';

const FENCE = /^ {0,3}(```|~~~)/m;
const BOX_DRAWING = /[─-▟]/;
const BORDER_LINE = /^\s*[+|].*[+|]\s*$/m;
const ALIGNED_SPACES = /\S {2,}\S/;
const INDENTED_NON_LIST = /^[ \t]+(?![-*+] |\d+[.)] )\S/m;

// The model lays a mockup out on a terminal grid: Hangul, CJK, kana and full-width forms take
// two cells, other characters one. A browser's monospace font has no exact two-cell glyph for
// the wide ones, and symbols it lacks (▢, ✓, arrows…) fall back to a font of another width — so
// a verbatim preview pins those characters to their cells; plain ASCII stays as text.
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/;
const PINNED_NARROW = /[\u00A0-\u10FF\u1160-\u2E7F\u303F\uA4D0-\uABFF\uD7A4-\uD7FF\uFB00-\uFE2F\uFE50-\uFEFF\uFF61-\uFFDF\uFFE7-\uFFFD]/;

export type GridRun = { cells: 0 | 1 | 2; text: string };

/** Splits verbatim preview text into runs: `cells` 2 / 1 = pin each character to that many cells, 0 = leave as text. */
export function splitGridRuns(text: string): GridRun[] {
  const runs: GridRun[] = [];
  for (const ch of text) {
    const cells: GridRun['cells'] = WIDE.test(ch) ? 2 : PINNED_NARROW.test(ch) ? 1 : 0;
    const last = runs.at(-1);
    if (last && last.cells === cells) last.text += ch;
    else runs.push({ cells, text: ch });
  }
  return runs;
}

export function choicePreviewMode(text: string): ChoicePreviewMode {
  if (FENCE.test(text)) return 'markdown';
  if (BOX_DRAWING.test(text) || BORDER_LINE.test(text) || ALIGNED_SPACES.test(text) || INDENTED_NON_LIST.test(text)) {
    return 'verbatim';
  }
  return 'markdown';
}
