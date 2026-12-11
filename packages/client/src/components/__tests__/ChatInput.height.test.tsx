/**
 * RU-03.3 v2 #36 — the chat input fits its height to what it shows (the text, or the
 * placeholder when empty) at its current width, whenever any of those changes. Before:
 * it measured only on a text change, and a send set the height to 0 by hand — a send
 * of attachments alone (the text already empty) left the box 0 tall, cutting the
 * placeholder; a width or placeholder change kept the old height.
 *
 * jsdom has no layout, so the content height is faked as a function of the box's
 * width and placeholder, and the ResizeObserver is a stub the test drives.
 *
 * RU-03.3 v2 verify22 신규-A — the height is measured on a hidden copy, never by
 * shrinking the box on screen (that shrink clamped the chat list's scroll position
 * at the bottom and jumped the list on every keystroke). The fake answers only for
 * the copy, and the box's own height writes are recorded.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ChatInput } from '../ChatInput';
import { useChatStore } from '../../stores/chatStore';
import { TEXTAREA_MEASURE_ATTR } from '../../utils/textareaHeight';

vi.mock('../../hooks/useWebSocket', () => ({ useWebSocket: () => ({ isConnected: true }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../services/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(async () => ({})) } }));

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

/**
 * The fake layout: a narrow box or a long placeholder wraps the empty box to two lines,
 * a long text takes three. Only the hidden measuring copy at 0 height measures.
 */
let width = 600;
function contentHeight(this: HTMLTextAreaElement) {
  if (!this.hasAttribute(TEXTAREA_MEASURE_ATTR) || this.style.height !== '0px') return 999;
  if (this.value.length > 30) return 90;
  return width < 300 || (this.value === '' && this.placeholder.length > 20) ? 60 : 30;
}
const notify = (el: Element, size: { width: number; height: number }) =>
  act(() => {
    observers.filter((o) => o.targets.includes(el)).forEach((o) => o.callback([{ contentRect: size }]));
  });
const textarea = () => document.querySelector('textarea')!;

describe('ChatInput height (RU-03.3 v2 #36)', () => {
  const originalRO = globalThis.ResizeObserver;
  beforeEach(() => {
    observers.length = 0;
    width = 600;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    useChatStore.setState({ isSessionLocked: false, currentSessionProvider: 'claude', inputRestore: null, refusedInputResent: null });
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(contentHeight);
  });
  afterEach(() => {
    globalThis.ResizeObserver = originalRO;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the empty box one line tall after a send of attachments alone', async () => {
    vi.spyOn(globalThis, 'FileReader').mockImplementation(() => {
      const reader = {
        readAsDataURL: vi.fn(function (this: FileReader) {
          setTimeout(() => {
            Object.defineProperty(this, 'result', { value: 'data:image/png;base64,iVBORw0KGgo=', configurable: true });
            this.onload?.(new ProgressEvent('load') as ProgressEvent<FileReader>);
          }, 10);
        }),
        onload: null as ((ev: ProgressEvent<FileReader>) => void) | null,
        onerror: null as ((ev: ProgressEvent<FileReader>) => void) | null,
        result: null,
      } as unknown as FileReader;
      return reader;
    });
    vi.useFakeTimers();
    const onSend = vi.fn();
    render(<ChatInput onSend={onSend} placeholder="short" />);
    expect(textarea().style.height).toBe('30px');

    await act(async () => {
      fireEvent.change(screen.getByTestId('file-input'), {
        target: { files: [new File([new Uint8Array(1024)], 'shot.png', { type: 'image/png' })] },
      });
      await vi.advanceTimersByTimeAsync(50);
    });
    fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('', [expect.objectContaining({ name: 'shot.png' })]);
    expect(textarea().style.height).toBe('30px');
  });

  it('measures again when the width changes, and only on a width change', () => {
    render(<ChatInput onSend={vi.fn()} placeholder="short" />);
    const el = textarea();
    notify(el, { width: 600, height: 30 });
    expect(el.style.height).toBe('30px');

    // Narrowed (a quick panel opened): the content wraps to two lines.
    width = 250;
    notify(el, { width: 250, height: 30 });
    expect(el.style.height).toBe('60px');

    // A height-only notice (the box's own height change) does not measure again.
    const spy = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => 999);
    notify(el, { width: 250, height: 60 });
    expect(el.style.height).toBe('60px');
    spy.mockImplementation(contentHeight);

    // Widened again: back to one line.
    width = 600;
    notify(el, { width: 600, height: 60 });
    expect(el.style.height).toBe('30px');
  });

  it('measures again when the empty box\'s placeholder changes', () => {
    const { rerender } = render(<ChatInput onSend={vi.fn()} placeholder="short" />);
    expect(textarea().style.height).toBe('30px');

    // A turn starts on a steerable engine: the long steering hint wraps to two lines.
    rerender(<ChatInput onSend={vi.fn()} placeholder="short" isStreaming canSteer onAbort={vi.fn()} />);
    expect(textarea().placeholder.length).toBeGreaterThan(20);
    expect(textarea().style.height).toBe('60px');

    // The turn ends: back to the short hint, one line.
    rerender(<ChatInput onSend={vi.fn()} placeholder="short" />);
    expect(textarea().style.height).toBe('30px');
  });

  it('writes only the final height to the box on screen while typing (verify22 신규-A)', () => {
    render(<ChatInput onSend={vi.fn()} placeholder="short" />);
    const el = textarea();
    expect(el.style.height).toBe('30px');
    const setHeight = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'height')!.set!;
    const writes: string[] = [];
    vi.spyOn(CSSStyleDeclaration.prototype, 'height', 'set').mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      if (this === el.style) writes.push(value);
      setHeight.call(this, value);
    });

    // Letters that keep one line: the box is not shrunk to measure, nor written at all.
    fireEvent.change(el, { target: { value: 'a' } });
    fireEvent.change(el, { target: { value: 'ab' } });
    expect(writes).toEqual([]);
    expect(el.style.height).toBe('30px');

    // A letter that adds lines: one write, the final height.
    fireEvent.change(el, { target: { value: 'x'.repeat(31) } });
    expect(writes).toEqual(['90px']);
    expect(el.style.height).toBe('90px');
  });

  it('stops watching the width once the input goes away', () => {
    const { unmount } = render(<ChatInput onSend={vi.fn()} />);
    const el = textarea();
    expect(observers.some((o) => o.targets.includes(el))).toBe(true);
    unmount();
    expect(observers.every((o) => !o.targets.includes(el))).toBe(true);
  });
});
