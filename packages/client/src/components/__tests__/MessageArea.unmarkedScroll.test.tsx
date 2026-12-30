/**
 * RU-03.2.1 v2 verify19 #24 (second layer) — a scroll nobody asked for.
 *
 * A scroll event with no reader input mark and no app command was judged by the
 * reader's 1px rule: up by more than 1px from the bottom = let go. That rule is the
 * reader's intent (a drag faster than the threshold) — but small upward moves come
 * from the layout too: a notice at the bottom hiding itself clips the position, a row
 * re-measures, scroll anchoring. Each let go of the bottom with nobody touching the
 * list, and the answers of turns nobody sent (a task-done notice, a chain item) piled
 * up below the view. Now an unmarked small move up keeps the pinned state (and puts a
 * pinned view back on the bottom); a far one still lets go; the reader's own moves are
 * judged as before.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MessageArea } from '../MessageArea';
import { useHistoryListContext } from '../../contexts/HistoryListContext';

// Stands in for the history list's position re-read: from inside a commit, the list makes
// its virtualizer read the real position. Before the fix the list dispatched the scroll
// event on the element itself (the fallback here), which the judgment took for a scroll.
let rereadNow: (() => void) | null = null;
function ListStandIn() {
  const ctx = useHistoryListContext() as (ReturnType<typeof useHistoryListContext> & { rereadPosition?: () => void }) | null;
  rereadNow = () => {
    if (ctx?.rereadPosition) ctx.rereadPosition();
    else ctx?.scrollElement?.dispatchEvent(new Event('scroll'));
  };
  return <div>Content</div>;
}

const BUTTON = '최신 메시지로 스크롤';

// The bottom is the reachable end, scrollHeight - clientHeight (jsdom does not clamp scrollTop).
function setHeights(el: HTMLElement, scrollHeight: number, clientHeight = 500) {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
}

const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

async function mountAtBottom(props: { deps?: unknown[]; streaming?: boolean } = {}) {
  const utils = render(
    <MessageArea scrollDependencies={props.deps ?? [1]} isStreaming={props.streaming}>Content</MessageArea>,
  );
  const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
  setHeights(el, 2000);
  // jsdom has no scrollTo (the smooth bottom scroll when not streaming).
  el.scrollTo = ((opts: ScrollToOptions) => { el.scrollTop = opts.top ?? el.scrollTop; }) as typeof el.scrollTo;
  await frame();
  el.scrollTop = 1500;
  fireEvent.scroll(el);
  expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  return { ...utils, el };
}

describe('MessageArea — unmarked scroll (RU-03.2.1 v2 verify19 #24)', () => {
  it('a small unmarked move up keeps the bottom: no button, back on the bottom', async () => {
    const { el } = await mountAtBottom();
    el.scrollTop = 1460; // 40px up, inside the 100px threshold — nobody touched the list
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('a turn nobody sent is followed after the layout clipped the position', async () => {
    const { el, rerender } = await mountAtBottom({ deps: [1], streaming: true });
    // A bottom notice hides itself: the content shrinks by 40 and the browser clips the
    // position to 1460. Before the scroll event is judged (a frame later) another
    // indicator grows by 40 with no command — the event reads 40px up, 40px from the bottom.
    setHeights(el, 1960);
    el.scrollTop = 1460;
    setHeights(el, 2000);
    fireEvent.scroll(el);
    await frame();

    // The next turn's chunk (a task-done notice turn — nobody sent it).
    setHeights(el, 2400);
    rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
    expect(el.scrollTop).toBe(1900);
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  });

  it('a far unmarked move up (a find-in-page jump) still lets go', async () => {
    const { el } = await mountAtBottom();
    el.scrollTop = 1200; // 300px from the bottom
    fireEvent.scroll(el);
    expect(await screen.findByLabelText(BUTTON)).toBeInTheDocument();
  });

  it('the reader: a touch drag of 2px up lets go at once (the rule is unchanged)', async () => {
    const { el } = await mountAtBottom();
    fireEvent.touchStart(el);
    el.scrollTop = 1498;
    fireEvent.scroll(el);
    expect(await screen.findByLabelText(BUTTON)).toBeInTheDocument();
  });

  it('momentum after a drag that let go stays let go — it is not pulled back down', async () => {
    const { el } = await mountAtBottom();
    fireEvent.touchStart(el);
    el.scrollTop = 1470;
    fireEvent.scroll(el);
    fireEvent.touchEnd(el);
    expect(await screen.findByLabelText(BUTTON)).toBeInTheDocument();

    // Unmarked momentum events, still inside the threshold.
    el.scrollTop = 1450;
    fireEvent.scroll(el);
    await frame();
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();
    expect(el.scrollTop).toBe(1450);
  });

  // Samsung Internet cancels a touch when it takes it over for a pan: the finger is still on
  // the list and no touchend follows. Taken for the finger lifting, the rest of a slow drag
  // up read as the layout's small moves and every chunk put the view back on the bottom
  // under the finger.
  const touchAt = (y: number) => ({ touches: [{ clientX: 100, clientY: y }] });

  it('a touch cancelled for a pan stays the reader\'s: a slow drag up mid-stream is not pulled back', async () => {
    const { el, rerender } = await mountAtBottom({ deps: [1], streaming: true });
    fireEvent.touchStart(el, touchAt(300));
    fireEvent.touchMove(el, touchAt(320));
    fireEvent.touchCancel(el);
    // The drag goes on with no touch events: small moves up, chunks arriving between them.
    el.scrollTop = 1485;
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(1485);
    setHeights(el, 2020);
    rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
    await frame();
    expect(el.scrollTop).toBe(1485);
    el.scrollTop = 1470;
    fireEvent.scroll(el);
    setHeights(el, 2040);
    rerender(<MessageArea scrollDependencies={[3]} isStreaming>Content</MessageArea>);
    await frame();
    expect(el.scrollTop).toBe(1470);
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();

    // The pan's scroll ended (finger lifted, momentum over): the next touch starts afresh.
    act(() => { el.dispatchEvent(new Event('scrollend')); });
    el.scrollTop = 1700; // back to the bottom by the reader's hand
    fireEvent.touchStart(el, touchAt(300));
    fireEvent.scroll(el);
    fireEvent.touchEnd(el);
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    setHeights(el, 2400);
    rerender(<MessageArea scrollDependencies={[4]} isStreaming>Content</MessageArea>);
    expect(el.scrollTop).toBe(1900);
  });

  it('a pan held past a cancel ends with its scroll: the bottom is followed again', async () => {
    const { el, rerender } = await mountAtBottom({ deps: [1], streaming: true });
    fireEvent.touchStart(el, touchAt(300));
    fireEvent.touchMove(el, touchAt(280)); // finger up: toward the bottom, which the list can't go
    fireEvent.touchCancel(el);
    setHeights(el, 2400);
    rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
    expect(el.scrollTop).toBe(1900);
  });

  it('a touch cancelled without moving (a long press) is over at once: the bottom is followed', async () => {
    const { el, rerender } = await mountAtBottom({ deps: [1], streaming: true });
    fireEvent.touchStart(el, touchAt(300));
    fireEvent.touchMove(el, touchAt(303));
    fireEvent.touchCancel(el);
    setHeights(el, 2400);
    rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
    expect(el.scrollTop).toBe(1900);
  });

  it('an unmarked move down to near the bottom pins (as before)', async () => {
    const { el } = await mountAtBottom();
    el.scrollTop = 1200;
    fireEvent.scroll(el);
    expect(await screen.findByLabelText(BUTTON)).toBeInTheDocument();
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  });

  // The middle-button tests run as Windows Chromium, where a middle press starts one
  // (RU-03.2.1 v2 verify23 #24 — the browser guess, below).
  const WINDOWS_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
  const asBrowser = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  beforeEach(() => { asBrowser(WINDOWS_CHROME); });
  afterEach(() => { vi.restoreAllMocks(); });

  // RU-03.2.1 v2 verify20 신규-가운데단추자동스크롤: the middle button's autoscroll is the
  // reader's scroll with no input mark — it moves a few px a frame, so every frame read as
  // "a small unmarked move up" and was put back on the bottom.
  // jsdom's fireEvent.pointerDown carries no button (no PointerEvent), hence MouseEvent.
  const middle = (type: string, el: EventTarget) =>
    act(() => { el.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true })); });
  async function autoscrollUp(el: HTMLElement, frames: number) {
    for (let i = 0; i < frames; i++) {
      el.scrollTop -= 8;
      fireEvent.scroll(el);
      await frame();
    }
  }

  it('middle-button autoscroll held down from the bottom moves up and lets go', async () => {
    const { el } = await mountAtBottom();
    middle('pointerdown', el);
    await autoscrollUp(el, 10);
    expect(el.scrollTop).toBe(1420);
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();
  });

  it('sticky middle-button autoscroll (pressed and released first) moves up and lets go', async () => {
    const { el } = await mountAtBottom();
    middle('pointerdown', el);
    middle('pointerup', window);
    await autoscrollUp(el, 10);
    expect(el.scrollTop).toBe(1420);
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();
  });

  it('the autoscroll mark ends with it: a key ends a sticky one, the release ends a held one', async () => {
    const { el } = await mountAtBottom();
    middle('pointerdown', el);
    middle('pointerup', window);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    el.scrollTop = 1460; // the layout's small move after it: kept on the bottom again
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);

    el.scrollTop = 1500;
    fireEvent.scroll(el);
    middle('pointerdown', el);
    el.scrollTop = 1520; // dragged down a little while held
    fireEvent.scroll(el);
    middle('pointerup', window);
    await frame();
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  });

  // RU-03.2.1 v2 verify21 신규-자동스크롤표지잔류: the mark ended only on a press inside
  // the list, a key, the window losing focus or the release of a drag that scrolled. A
  // sticky autoscroll ended by a press outside the list (the bottom button), by the release
  // of the press that ends it (Chromium keeps the press itself from the page), or a held
  // one dragged without the list moving left the mark up — and it took the layout's small
  // moves and the app's own scrolls for the reader's.
  const press = (el: Element, button = 0) => act(() => {
    el.dispatchEvent(new MouseEvent('pointerdown', { button, bubbles: true }));
    el.dispatchEvent(new MouseEvent('pointerup', { button, bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { button, bubbles: true }));
  });
  // The smooth bottom scroll arrives: its last scroll event, then its end (jsdom's scrollTo
  // stand-in writes the position at once and sends neither).
  async function settle(el: HTMLElement) {
    fireEvent.scroll(el);
    act(() => { el.dispatchEvent(new Event('scrollend')); });
    await frame();
  }
  async function stickyAutoscrollUp(el: HTMLElement) {
    middle('pointerdown', el);
    middle('pointerup', window);
    await autoscrollUp(el, 10);
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();
  }

  it('a sticky autoscroll ended by the bottom button leaves no mark: the layout\'s small move up keeps the bottom', async () => {
    const { el } = await mountAtBottom();
    await stickyAutoscrollUp(el);
    press(screen.getByLabelText(BUTTON));
    await settle(el);
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('a sticky autoscroll ended by the bottom button mid-stream: the smooth scroll is the app\'s, the next chunk is followed', async () => {
    const { el, rerender } = await mountAtBottom({ deps: [1], streaming: true });
    await stickyAutoscrollUp(el);
    press(screen.getByLabelText(BUTTON));
    el.scrollTop = 1300; // an event from the middle of the smooth scroll
    fireEvent.scroll(el);
    setHeights(el, 2400);
    rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
    expect(el.scrollTop).toBe(1900);
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  });

  it.each([
    ['the middle button', 1],
    ['the main button', 0],
  ])('the release of the press that ends a sticky autoscroll (%s) ends the mark', async (_name, button) => {
    const { el } = await mountAtBottom();
    await stickyAutoscrollUp(el);
    act(() => { window.dispatchEvent(new MouseEvent('pointerup', { button })); });
    el.scrollTop = 1500; // back to the bottom
    fireEvent.scroll(el);
    await settle(el);
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('a held autoscroll dragged without the list moving (down at the bottom) ends at its release', async () => {
    const { el } = await mountAtBottom();
    act(() => { el.dispatchEvent(new MouseEvent('pointerdown', { button: 1, bubbles: true, clientX: 100, clientY: 100 })); });
    act(() => { window.dispatchEvent(new MouseEvent('pointermove', { button: -1, clientX: 100, clientY: 140 })); });
    act(() => { window.dispatchEvent(new MouseEvent('pointerup', { button: 1, clientX: 100, clientY: 140 })); });
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('a middle press on a link starts no autoscroll and marks nothing', async () => {
    const utils = render(<MessageArea scrollDependencies={[1]}><a href="https://example.com">link</a></MessageArea>);
    const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
    setHeights(el, 2000);
    el.scrollTo = ((opts: ScrollToOptions) => { el.scrollTop = opts.top ?? el.scrollTop; }) as typeof el.scrollTo;
    await frame();
    el.scrollTop = 1500;
    fireEvent.scroll(el);
    middle('pointerdown', screen.getByText('link'));
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
  });

  // RU-03.2.1 v2 verify23 #24 (owner Q32 ⓑ): a middle press marked an autoscroll wherever it
  // landed — on browsers that start none (macOS, Linux), on a list with nothing to scroll and
  // over a box inside the list that takes the autoscroll. Watched with no input after it, the
  // layout's small move up was then the reader's and let go of the bottom.
  async function pressReleaseThenLayoutMove(el: HTMLElement, on: EventTarget = el) {
    middle('pointerdown', on);
    middle('pointerup', window);
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
  }

  it.each([
    ['macOS Chrome', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'],
    ['Linux Firefox', 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'],
    ['a Windows browser that is neither (old WebKit)', 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/605.1.15 (KHTML, like Gecko)'],
  ])('a middle press on %s starts no autoscroll: the layout\'s small move up keeps the bottom', async (_name, ua) => {
    asBrowser(ua);
    const { el } = await mountAtBottom();
    await pressReleaseThenLayoutMove(el);
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('Windows Firefox starts one, as Chromium does: the sticky autoscroll moves up and lets go', async () => {
    asBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0');
    const { el } = await mountAtBottom();
    middle('pointerdown', el);
    middle('pointerup', window);
    await autoscrollUp(el, 10);
    expect(screen.getByLabelText(BUTTON)).toBeInTheDocument();
  });

  it('a middle press on a list with nothing to scroll starts no autoscroll', async () => {
    const { el } = await mountAtBottom();
    // The content shrank to fit (the press sees nothing to scroll), then the layout grows
    // it back a little: the position the browser left reads 40px up.
    setHeights(el, 500);
    middle('pointerdown', el);
    middle('pointerup', window);
    setHeights(el, 2000);
    el.scrollTop = 1460;
    fireEvent.scroll(el);
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('a middle press over a scrollable box inside the list autoscrolls that box, not the list', async () => {
    const utils = render(
      <MessageArea scrollDependencies={[1]}>
        <div data-testid="inner" style={{ overflowY: 'auto' }}><span>output</span></div>
      </MessageArea>,
    );
    const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
    setHeights(el, 2000);
    el.scrollTo = ((opts: ScrollToOptions) => { el.scrollTop = opts.top ?? el.scrollTop; }) as typeof el.scrollTo;
    setHeights(screen.getByTestId('inner'), 400, 200);
    await frame();
    el.scrollTop = 1500;
    fireEvent.scroll(el);
    await pressReleaseThenLayoutMove(el, screen.getByText('output'));
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(1500);
  });

  it('the list re-reading its position mid-commit (a short list, 140px from the bottom) does not let go', async () => {
    const utils = render(<MessageArea scrollDependencies={[1]} isStreaming><ListStandIn /></MessageArea>);
    const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
    setHeights(el, 1127, 417);
    await frame();
    el.scrollTop = 710;
    fireEvent.scroll(el);
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();

    // Measured (C-02-05 on the isolated container): the live reply taken out, the history
    // rows not sized yet — the position clipped to 508, the content back at 1065.
    setHeights(el, 1065, 417);
    el.scrollTop = 508;
    act(() => { rereadNow?.(); });
    await frame();
    expect(screen.queryByLabelText(BUTTON)).not.toBeInTheDocument();
    expect(el.scrollTop).toBe(648);
  });
});
