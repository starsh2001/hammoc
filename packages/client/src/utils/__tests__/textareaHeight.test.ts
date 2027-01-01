/**
 * RU-03.3 v2 verify22 신규-A — the textarea height is measured on one hidden copy
 * that follows the real box (width, box model, text styles, value, placeholder), so
 * the box on screen is only read, and written once with the final value.
 *
 * jsdom has no layout: `scrollHeight` is faked to report what the copy holds.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { fitTextareaHeight, measureTextareaContentHeight, TEXTAREA_MEASURE_ATTR } from '../textareaHeight';

function realBox(style: string, value = '', placeholder = '') {
  const el = document.createElement('textarea');
  el.setAttribute('style', style);
  el.value = value;
  el.placeholder = placeholder;
  document.body.appendChild(el);
  return el;
}

describe('textarea height measuring (RU-03.3 v2 verify22 신규-A)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('measures on a hidden fixed copy that takes the real box\'s width, styles, value and placeholder', () => {
    const seen: Array<Record<string, string>> = [];
    let mirror: HTMLTextAreaElement | null = null;
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLTextAreaElement) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- the spied getter's receiver is the hidden measuring copy; the test keeps it to inspect after measuring
      mirror = this;
      seen.push({
        mirror: String(this.hasAttribute(TEXTAREA_MEASURE_ATTR)),
        inDocument: String(this.isConnected),
        height: this.style.height,
        width: this.style.width,
        paddingTop: this.style.paddingTop,
        minHeight: this.style.minHeight,
        fontSize: this.style.fontSize,
        lineHeight: this.style.lineHeight,
        value: this.value,
        placeholder: this.placeholder,
      });
      return 44;
    });
    const el = realBox('width: 123px; padding-top: 4px; min-height: 22px; font-size: 13px; line-height: 20px; height: 30px', 'hello', 'Type here');

    expect(measureTextareaContentHeight(el)).toBe(44);
    expect(seen).toEqual([{
      mirror: 'true', inDocument: 'true', height: '0px', width: '123px', paddingTop: '4px', minHeight: '22px',
      fontSize: '13px', lineHeight: '20px', value: 'hello', placeholder: 'Type here',
    }]);
    // The box on screen keeps its height — it is only read.
    expect(el.style.height).toBe('30px');

    // The copy is hidden, out of layout and out of reach, and leaves once read.
    const copy = mirror as unknown as HTMLTextAreaElement;
    expect(copy.style.position).toBe('fixed');
    expect(copy.style.visibility).toBe('hidden');
    expect(copy.style.pointerEvents).toBe('none');
    expect(copy.getAttribute('aria-hidden')).toBe('true');
    expect(copy.tabIndex).toBe(-1);
    expect(copy.isConnected).toBe(false);
    expect(document.querySelectorAll(`[${TEXTAREA_MEASURE_ATTR}]`)).toHaveLength(0);
  });

  it('follows the real box on every measure', () => {
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLTextAreaElement) {
      if (!this.hasAttribute(TEXTAREA_MEASURE_ATTR)) return 999;
      return this.style.width === '200px' && this.placeholder === 'changed' ? 60 : 30;
    });
    const el = realBox('width: 400px');
    expect(measureTextareaContentHeight(el)).toBe(30);
    el.style.width = '200px';
    el.placeholder = 'changed';
    expect(measureTextareaContentHeight(el)).toBe(60);
  });

  it('fits with a floor and writes only a changed height', () => {
    let content = 10;
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => content);
    const el = realBox('height: 28px');
    const setHeight = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'height')!.set!;
    const writes: string[] = [];
    vi.spyOn(CSSStyleDeclaration.prototype, 'height', 'set').mockImplementation(function (this: CSSStyleDeclaration, value: string) {
      if (this === el.style) writes.push(value);
      setHeight.call(this, value);
    });

    fitTextareaHeight(el, 28);
    expect(writes).toEqual([]);
    content = 50;
    fitTextareaHeight(el, 28);
    expect(writes).toEqual(['50px']);
    expect(el.style.height).toBe('50px');
  });
});
