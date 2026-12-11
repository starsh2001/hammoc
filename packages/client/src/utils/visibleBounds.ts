const CLIPPING_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip']);

/**
 * The part of the screen an absolute popup anchored to `el` (a card's ⋮ menu)
 * can actually be seen in: the viewport cut down by every ancestor that clips
 * its overflow (a list's own scroll box, the layout's content box). An absolute
 * menu cannot paint past them, so the window alone is the wrong measure — on
 * phones the list box ends above the window's bottom edge.
 *
 * A top-sticky bar laid out before one of those ancestors (the session toolbar
 * before the list box) is painted over whatever scrolls under it, so the visible
 * area starts below its bottom edge too — otherwise, once the list is scrolled
 * past its own top, the room above counts the strip the toolbar covers. Only
 * earlier siblings of the ancestor chain matter: a sticky bar nested deeper
 * stays inside its own parent box, which lies above the card.
 */
export function visibleBounds(el: HTMLElement): { top: number; bottom: number } {
  const own = el.getBoundingClientRect();
  let top = 0;
  let bottom = window.innerHeight;
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = window.getComputedStyle(node);
    if (CLIPPING_OVERFLOW.has(overflowY)) {
      const r = node.getBoundingClientRect();
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const style = window.getComputedStyle(sib);
      if (style.position !== 'sticky' || style.top === 'auto' || style.top === '') continue;
      const r = sib.getBoundingClientRect();
      // a sticky column beside the card (no horizontal overlap) covers nothing above it
      if (r.right <= own.left || r.left >= own.right) continue;
      top = Math.max(top, r.bottom);
    }
  }
  return { top, bottom };
}
