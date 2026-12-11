/**
 * RU-03.2.2 v2 #20 — the job input fits its height to the content (the placeholder
 * when empty) again when its width changes, not only when the text changes: a box
 * measured one line tall at a wide width kept that height after narrowing, cutting
 * the wrapped placeholder's second line.
 *
 * jsdom has no layout, so the content height is faked as a function of the box's
 * width and the ResizeObserver is a stub the test drives.
 *
 * RU-03.3 v2 verify22 신규-A — the height is measured on a hidden copy, never by
 * shrinking the box on screen (that shrink clamped the scroll position of the list
 * or page above). The fake answers only for the copy.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

vi.mock('../../../services/api/representative', () => ({ representativeApi: { startConversation: vi.fn() } }));

import { HamiJobInput } from '../HamiJobInput';
import { useHamiTabStore } from '../../../stores/hamiTabStore';
import { usePreferencesStore } from '../../../stores/preferencesStore';
import { TEXTAREA_MEASURE_ATTR } from '../../../utils/textareaHeight';

type Callback = (entries: Array<{ contentRect: { width: number; height: number } }>) => void;
const observers: Array<{ callback: Callback; targets: Element[] }> = [];
class FakeResizeObserver {
  private readonly entry: { callback: Callback; targets: Element[] };
  constructor(callback: Callback) {
    this.entry = { callback, targets: [] };
    observers.push(this.entry);
  }
  observe(target: Element) { this.entry.targets.push(target); }
  unobserve() {}
  disconnect() { this.entry.targets = []; }
}

/** The fake layout: the width (and a long text) decides the lines; only the hidden copy at 0 height measures. */
let width = 600;
function contentHeight(this: HTMLTextAreaElement) {
  if (!this.hasAttribute(TEXTAREA_MEASURE_ATTR) || this.style.height !== '0px') return 999;
  if (this.value.length > 30) return 60;
  return width < 300 ? 40 : 20;
}
const notify = (el: Element, size: { width: number; height: number }) =>
  act(() => {
    observers.filter((o) => o.targets.includes(el)).forEach((o) => o.callback([{ contentRect: size }]));
  });

describe('HamiJobInput height (RU-03.2.2 v2 #20)', () => {
  const originalRO = globalThis.ResizeObserver;
  beforeEach(() => {
    observers.length = 0;
    width = 600;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    useHamiTabStore.setState({ draft: '', draftMentions: [], draftSending: false });
    usePreferencesStore.setState({ preferences: {}, loaded: true });
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(contentHeight);
  });
  afterEach(() => {
    globalThis.ResizeObserver = originalRO;
    vi.restoreAllMocks();
  });

  it('re-fits the height when the box narrows, and only on a width change', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    notify(el, { width: 600, height: 20 });
    expect(el.style.height).toBe('20px');

    // Narrowed: the placeholder wraps to two lines and the box grows to show both.
    width = 250;
    notify(el, { width: 250, height: 20 });
    expect(el.style.height).toBe('40px');

    // A height-only notice (the box's own height change) does not measure again.
    const spy = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => 999);
    notify(el, { width: 250, height: 40 });
    expect(el.style.height).toBe('40px');
    spy.mockImplementation(contentHeight);

    // Widened again: back to one line.
    width = 600;
    notify(el, { width: 600, height: 40 });
    expect(el.style.height).toBe('20px');
  });

  it('writes only the final height to the box on screen while typing (verify22 신규-A)', () => {
    render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    const el = screen.getByTestId('hami-tab-input') as HTMLTextAreaElement;
    expect(el.style.height).toBe('20px');
    const setHeight = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'height')!.set!;
    const writes: string[] = [];
    vi.spyOn(CSSStyleDeclaration.prototype, 'height', 'set').mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      if (this === el.style) writes.push(value);
      setHeight.call(this, value);
    });

    fireEvent.change(el, { target: { value: 'a' } });
    expect(writes).toEqual([]);
    expect(el.style.height).toBe('20px');

    fireEvent.change(el, { target: { value: 'x'.repeat(31) } });
    expect(writes).toEqual(['60px']);
    expect(el.style.height).toBe('60px');
  });

  it('stops watching the width once the input goes away', () => {
    const { unmount } = render(<HamiJobInput testIdPrefix="hami-tab" onSent={vi.fn()} />);
    expect(observers.some((o) => o.targets.length > 0)).toBe(true);
    unmount();
    expect(observers.every((o) => o.targets.length === 0)).toBe(true);
  });
});
