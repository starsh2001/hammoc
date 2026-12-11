/**
 * Content height of an auto-growing textarea, measured without touching the box on
 * screen (RU-03.3 v2 verify22 신규-A).
 *
 * The usual way — set the box's own height to 0, read `scrollHeight`, set it back —
 * shrinks the box for one synchronous layout. A scroll area beside it (the chat
 * list above the input) grows for that moment, the browser clamps its scroll
 * position to the new, shorter end, and the clamp survives the box growing back:
 * the list jumps by (box height − min height) on every keystroke and is pulled back
 * a frame later.
 *
 * Instead a hidden copy measures: a fixed-position textarea (fixed boxes take no
 * part in any scroll overflow or sibling layout) that takes the real box's computed
 * width, box model, text styles, value and placeholder, set to 0 height — the same
 * state the real box had at the moment the old way read it, so the result is the
 * same number. The copy is in the document only while it is read.
 */

/** Marks the measuring copy (tests find it by this attribute). */
export const TEXTAREA_MEASURE_ATTR = 'data-textarea-measure';

/** What decides how the content wraps and how tall it is, copied from the real box. */
const COPIED_PROPERTIES = [
  'box-sizing',
  'width',
  'min-height',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'font-stretch',
  'font-kerning',
  'font-feature-settings',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-transform',
  'text-indent',
  'tab-size',
  'white-space',
  'word-break',
  'overflow-wrap',
  'direction',
  // A vertical scrollbar takes width on desktop and changes the wrapping.
  'overflow-y',
  'scrollbar-width',
  'scrollbar-gutter',
] as const;

const mirrors = new WeakMap<Document, HTMLTextAreaElement>();

function getMirror(doc: Document): HTMLTextAreaElement {
  const existing = mirrors.get(doc);
  if (existing) return existing;
  const mirror = doc.createElement('textarea');
  mirror.setAttribute(TEXTAREA_MEASURE_ATTR, '');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.tabIndex = -1;
  mirror.readOnly = true;
  mirror.rows = 1;
  const s = mirror.style;
  s.setProperty('position', 'fixed');
  s.setProperty('top', '0');
  s.setProperty('left', '0');
  s.setProperty('visibility', 'hidden');
  s.setProperty('pointer-events', 'none');
  s.setProperty('z-index', '-1');
  s.setProperty('resize', 'none');
  s.setProperty('max-height', 'none');
  s.setProperty('height', '0px');
  mirrors.set(doc, mirror);
  return mirror;
}

/**
 * The textarea's content height (its `scrollHeight` at 0 height under its own
 * min-height) for what it shows now — the value, or the placeholder when empty — at
 * its current width. The box on screen is only read.
 */
export function measureTextareaContentHeight(el: HTMLTextAreaElement): number {
  const doc = el.ownerDocument;
  const mirror = getMirror(doc);
  const computed = doc.defaultView?.getComputedStyle(el);
  if (computed) {
    for (const prop of COPIED_PROPERTIES) {
      mirror.style.setProperty(prop, computed.getPropertyValue(prop));
    }
  }
  mirror.style.setProperty('height', '0px');
  mirror.placeholder = el.placeholder;
  mirror.value = el.value;
  doc.body.appendChild(mirror);
  try {
    return mirror.scrollHeight;
  } finally {
    mirror.remove();
  }
}

/**
 * Fit the box to its content (at least `minPx`). Writes the box's height once, only
 * with the final value, and not at all when it is already that.
 */
export function fitTextareaHeight(el: HTMLTextAreaElement, minPx = 0): void {
  const next = `${Math.max(measureTextareaContentHeight(el), minPx)}px`;
  if (el.style.height !== next) el.style.height = next;
}
