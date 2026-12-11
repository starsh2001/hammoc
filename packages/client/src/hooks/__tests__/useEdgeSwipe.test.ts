/**
 * useEdgeSwipe — close gesture (RU-13.6 v2 #9): with the panel open, a sideways scroll of code,
 * a diff or a table that happens to end near an edge must not close the panel.
 */

import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useEdgeSwipe } from '../useEdgeSwipe';

const WIDTH = 400;

function touchEvent(type: string, x: number, y: number): Event {
  const event = new Event(type, { bubbles: true });
  const touch = { identifier: 1, clientX: x, clientY: y };
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] });
  Object.defineProperty(event, 'changedTouches', { value: [touch] });
  return event;
}

function swipe(target: Element, fromX: number, toX: number) {
  target.dispatchEvent(touchEvent('touchstart', fromX, 300));
  target.dispatchEvent(touchEvent('touchend', toX, 310));
}

describe('useEdgeSwipe close gesture', () => {
  const nodes: Element[] = [];
  const mount = <T extends Element>(el: T): T => {
    document.body.appendChild(el);
    nodes.push(el);
    return el;
  };

  afterEach(() => {
    nodes.splice(0).forEach((n) => n.remove());
  });

  function setup() {
    Object.defineProperty(window, 'innerWidth', { value: WIDTH, configurable: true });
    const onClose = vi.fn();
    const onOpen = vi.fn();
    renderHook(() => useEdgeSwipe({ isOpen: true, enabled: true, onOpen, onClose }));
    return { onClose };
  }

  it('ignores a sideways scroll of overflowing content that ends near the left edge', () => {
    const { onClose } = setup();
    const scroller = mount(document.createElement('pre'));
    scroller.style.overflowX = 'auto';
    Object.defineProperty(scroller, 'scrollWidth', { value: 1200 });
    Object.defineProperty(scroller, 'clientWidth', { value: 360 });
    const line = scroller.appendChild(document.createElement('span'));

    swipe(line, 220, 40);

    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores a swipe away from the edge it ends near', () => {
    const { onClose } = setup();
    const plain = mount(document.createElement('div'));

    swipe(plain, 2, 55); // moves right (inward), yet ends inside the left close zone

    expect(onClose).not.toHaveBeenCalled();
  });

  it('still closes on a swipe toward an edge over non-scrolling content', () => {
    const { onClose } = setup();
    const plain = mount(document.createElement('div'));

    swipe(plain, 220, 40);
    expect(onClose).toHaveBeenCalledWith('left');

    swipe(plain, 180, 370);
    expect(onClose).toHaveBeenCalledWith('right');
  });
});
