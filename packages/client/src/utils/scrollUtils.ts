/**
 * Container-scoped scroll utilities.
 * Replaces native `scrollIntoView` which on mobile browsers can scroll
 * ALL ancestor containers (including the page body), pushing fixed UI
 * elements off-screen.
 */

interface ScrollIntoContainerOptions {
  /** Where to position the element within the container viewport */
  block?: 'center' | 'start' | 'end' | 'nearest';
  /** Use smooth scroll animation */
  smooth?: boolean;
}

/**
 * The edge 'nearest' aligns `element` by, from the layout right now: 'start' when its
 * top edge is above the view, 'end' when it reaches below it, null when it is already
 * fully visible. An element taller than the view answers the other edge once aligned
 * by one, so a scroll that measures its target again must fix the edge when it starts
 * (RU-03.2.3 v2 verify23 신규-nearest왕복).
 */
export function nearestEdge(container: HTMLElement, element: HTMLElement): 'start' | 'end' | null {
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const top = elementRect.top - containerRect.top;
  const bottom = elementRect.bottom - containerRect.top;
  if (top >= 0 && bottom <= container.clientHeight) return null;
  return top < 0 ? 'start' : 'end';
}

/**
 * Where `container` must scroll for `element` to sit at the `block` position, from
 * the layout right now (clamped to the scroll range). null for 'nearest' when the
 * element is already fully visible — nowhere to go.
 */
export function containerScrollTarget(
  container: HTMLElement,
  element: HTMLElement,
  block: NonNullable<ScrollIntoContainerOptions['block']> = 'center',
): number | null {
  if (block === 'nearest') {
    const edge = nearestEdge(container, element);
    if (edge === null) return null; // already fully visible — nowhere to go
    block = edge;
  }

  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();

  // Element position relative to the container's visible area
  const elementTopInContainer = elementRect.top - containerRect.top;
  const elementBottomInContainer = elementRect.bottom - containerRect.top;

  let targetScrollTop: number;

  switch (block) {
    case 'start':
      targetScrollTop = container.scrollTop + elementTopInContainer;
      break;
    case 'end':
      targetScrollTop =
        container.scrollTop + elementBottomInContainer - container.clientHeight;
      break;
    case 'center':
      targetScrollTop =
        container.scrollTop +
        elementTopInContainer -
        container.clientHeight / 2 +
        element.offsetHeight / 2;
      break;
  }

  // Clamp to valid scroll range
  return Math.max(
    0,
    Math.min(targetScrollTop, container.scrollHeight - container.clientHeight),
  );
}

/**
 * Scroll a container so that `element` is visible at the given `block` position.
 * Unlike `element.scrollIntoView()`, this ONLY scrolls the specified container
 * and never propagates to ancestor scroll containers or the page viewport.
 */
export function scrollElementIntoContainer(
  container: HTMLElement,
  element: HTMLElement,
  options: ScrollIntoContainerOptions = {},
): void {
  const { block = 'center', smooth = false } = options;
  const targetScrollTop = containerScrollTarget(container, element, block);
  if (targetScrollTop === null) return;

  if (smooth) {
    container.scrollTo({ top: targetScrollTop, behavior: 'smooth' });
  } else {
    container.scrollTop = targetScrollTop;
  }
}
