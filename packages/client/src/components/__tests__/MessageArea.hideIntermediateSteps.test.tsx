/**
 * MessageArea — hidden intermediate steps in the streaming area (the chat header toggle).
 *
 * The live turn follows the same rule as the settled list: thinking, tool calls,
 * task notices and tool summaries are left out; the text, and anything still
 * waiting on the user (a tool call asking for permission), stay.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { createRef, useEffect, type ReactNode } from 'react';
import { MessageArea, type MessageAreaHandle } from '../MessageArea';
import { useChatStore, type StreamingSegment } from '../../stores/chatStore';
import { useHistoryListContext, type HistoryListContextValue, type HistoryListJump } from '../../contexts/HistoryListContext';

vi.mock('../MessageBubble', () => ({
  MessageBubble: ({ message }: { message: { content: string } }) => <div data-testid="bubble">{message.content}</div>,
}));

vi.mock('../ToolCard', () => ({
  ToolCard: ({ toolName }: { toolName: string }) => <div data-tool-card="">{toolName}</div>,
}));

vi.stubGlobal('ResizeObserver', vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() })));

const segments: StreamingSegment[] = [
  { type: 'thinking', content: 'pondering' },
  { type: 'tool', toolCall: { id: 't-read', name: 'Read', input: {} }, status: 'completed' },
  { type: 'task_notification', taskId: 'bg-1', status: 'completed', summary: 'build finished' },
  { type: 'tool_summary', summary: 'read three files', precedingToolUseIds: ['t-read'] },
  { type: 'text', content: 'Here is the answer' },
  // Waiting on the user — the area stops here (nothing renders below an unanswered approval).
  { type: 'tool', toolCall: { id: 't-bash', name: 'Bash', input: {} }, status: 'pending', permissionStatus: 'waiting' },
];

describe('MessageArea hidden intermediate steps', () => {
  beforeEach(() => {
    useChatStore.setState({
      streamingMessageId: 'm',
      generationProgress: null,
      streamingStartedAt: null,
      lastResultError: null,
      contextUsage: null,
    });
  });

  // A thinking block's header (collapsed by default): its expand toggle.
  const thinkingBlocks = () => document.querySelectorAll('button[aria-expanded][aria-controls]');

  it('shows every step by default', () => {
    render(<MessageArea streamingSegments={segments} isStreaming />);

    expect(thinkingBlocks()).toHaveLength(1);
    expect(document.getElementById('tool-t-read')).not.toBeNull();
    expect(screen.getByText(/build finished/)).toBeInTheDocument();
    expect(screen.getByText('read three files')).toBeInTheDocument();
    expect(screen.getByTestId('bubble')).toHaveTextContent('Here is the answer');
    expect(document.getElementById('tool-t-bash')).not.toBeNull();
  });

  it('leaves thinking, finished tool calls, task notices and tool summaries out', () => {
    render(<MessageArea streamingSegments={segments} isStreaming hideIntermediateSteps />);

    expect(thinkingBlocks()).toHaveLength(0);
    expect(document.getElementById('tool-t-read')).toBeNull();
    expect(screen.queryByText(/build finished/)).not.toBeInTheDocument();
    expect(screen.queryByText('read three files')).not.toBeInTheDocument();
    // The answer, and the call waiting for the user's approval, stay.
    expect(screen.getByTestId('bubble')).toHaveTextContent('Here is the answer');
    expect(document.getElementById('tool-t-bash')).not.toBeNull();
    // The turn waits on that approval: its card is what shows — no "generating"
    // indicator under it (RU-03.2.1 v2 #15).
    expect(screen.queryByText('응답 생성 중...')).not.toBeInTheDocument();
  });
});

describe('MessageArea reading position across the hide toggle', () => {
  // Layout stand-in (jsdom has none): every row has a place in the scroll content
  // (`layout`, px from the content top) and its rect is that place minus the scroll
  // position, so a toggle (rows moving in the content) and a scroll both show. The view
  // is 500px tall over a 5000px content.
  type Box = { top: number; height: number };
  let layout: Record<string, Box> = {};
  let scroller: HTMLElement | null = null;
  let rectSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    layout = {};
    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.messageId !== undefined ? layout[this.dataset.messageId] : undefined;
      const top = box ? box.top - (scroller?.scrollTop ?? 0) : 0;
      const height = box ? box.height : this === scroller ? 500 : 0;
      return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
  });
  afterEach(() => rectSpy.mockRestore());

  /** Rows in the given order; ids starting with `t` are intermediate steps. */
  const Rows = ({ ids }: { ids: string[] }) => (
    <>
      {ids.map((id) => (
        <div key={id} data-message-id={id} data-intermediate-step={id.startsWith('t') ? '' : undefined}>{id}</div>
      ))}
    </>
  );

  /** A list stand-in that registers its layout facts with MessageArea, as the virtualized list does. */
  let listCtx: HistoryListContextValue | null = null;
  function FakeList({ jump, children }: { jump?: Partial<HistoryListJump>; children: ReactNode }) {
    const ctx = useHistoryListContext();
    listCtx = ctx;
    useEffect(() => {
      ctx?.registerJump({ indexOf: () => -1, scrollToIndex: () => {}, spanOf: () => null, nearestKept: () => null, holdSizeCorrections: () => {}, ...jump });
    }, [ctx, jump]);
    return <>{children}</>;
  }

  /**
   * Mount scrolled up to `scrollTop` (not pinned to the bottom). `toggle` hides or shows
   * the steps the way the page does: the reading position is taken, then the rows move
   * to `next` and the list re-renders.
   */
  async function mountAt(ui: (hidden: boolean) => ReactNode, scrollTop: number) {
    const ref = createRef<MessageAreaHandle>();
    const utils = render(<MessageArea ref={ref}>{ui(false)}</MessageArea>);
    const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
    scroller = el;
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 5000 });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    el.scrollTop = scrollTop + 300;
    fireEvent.scroll(el);
    el.scrollTop = scrollTop;
    fireEvent.scroll(el);
    const toggle = (hidden: boolean, next: Record<string, Box>) => {
      act(() => { ref.current!.holdReadingPosition(); });
      layout = next;
      utils.rerender(<MessageArea ref={ref} hideIntermediateSteps={hidden}>{ui(hidden)}</MessageArea>);
    };
    return { el, ref, toggle };
  }

  // Shown: b (top edge cut off), c, three steps, e below the view. The view is 800..1300.
  const shown: Record<string, Box> = {
    b: { top: 780, height: 120 }, c: { top: 916, height: 100 },
    t1: { top: 1032, height: 100 }, t2: { top: 1148, height: 100 }, t3: { top: 1264, height: 100 },
    e: { top: 1380, height: 100 },
  };
  // Hidden: the steps are gone, e moved up under c.
  const hidden: Record<string, Box> = { b: shown.b, c: shown.c, e: { top: 1032, height: 100 } };
  const ids = (h: boolean) => (h ? ['b', 'c', 'e'] : ['b', 'c', 't1', 't2', 't3', 'e']);

  it('holds the last card that stays and is mostly in view, by its bottom edge', async () => {
    // d only peeks in at the bottom edge (32 of its 300px): not the card being read.
    layout = { a: { top: 650, height: 200 }, b: { top: 870, height: 150 }, t: { top: 1036, height: 100 }, c: { top: 1152, height: 100 }, d: { top: 1268, height: 300 } };
    const { el, toggle } = await mountAt((h) => <Rows ids={h ? ['a', 'b', 'c', 'd'] : ['a', 'b', 't', 'c', 'd']} />, 800);

    // Hiding drops the step above c: c and d move up 116px in the content.
    toggle(true, { a: layout.a, b: layout.b, c: { top: 1036, height: 100 }, d: { top: 1152, height: 300 } });

    // c's bottom edge stays 452px down the view; the cards above it slid down instead.
    expect(el.scrollTop).toBe(684);
    expect(layout.c.top + layout.c.height - el.scrollTop).toBe(452);
  });

  it('toggling back without scrolling holds the same card, so the round trip ends where it began', async () => {
    layout = { ...shown };
    const { el, toggle } = await mountAt((h) => <Rows ids={ids(h)} />, 800);

    toggle(true, hidden);
    // c is held (nothing above it changed); e slid up into view and is now the last card in view…
    expect(el.scrollTop).toBe(800);

    toggle(false, shown);
    // …but going back holds c again, not e: the original view returns.
    expect(el.scrollTop).toBe(800);
  });

  it('with only steps in view, hiding them leaves the message before them ending mid-view', async () => {
    // p ends above the view; the view (800..1300) holds nothing but steps.
    layout = { p: { top: 500, height: 200 }, t1: { top: 716, height: 300 }, t2: { top: 1032, height: 300 }, q: { top: 1348, height: 100 } };
    const jump = { nearestKept: (id: string) => (id === 't1' ? { id: 'p', before: true } : null) };
    const { el, toggle } = await mountAt((h) => <FakeList jump={jump}><Rows ids={h ? ['p', 'q'] : ['p', 't1', 't2', 'q']} /></FakeList>, 800);

    toggle(true, { p: layout.p, q: { top: 716, height: 100 } });

    // p's bottom edge (700 in the content) sits mid-view (250px down), q right below it.
    expect(el.scrollTop).toBe(450);
  });

  // RU-03.2.1 v2 #42 (verify35 신규-A) — the mid-view place is made up, not where p was:
  // toggling back without scrolling returns to the steps the reader had in view.
  describe('back from a steps-only collapse (#42)', () => {
    const stepsShown: Record<string, Box> = { p: { top: 500, height: 200 }, t1: { top: 716, height: 300 }, t2: { top: 1032, height: 300 }, q: { top: 1348, height: 100 } };
    const stepsHidden: Record<string, Box> = { p: stepsShown.p, q: { top: 716, height: 100 } };
    const jump = { nearestKept: (id: string) => (id === 't1' ? { id: 'p', before: true } : null) };
    const mountSteps = () => {
      layout = { ...stepsShown };
      return mountAt((h) => <FakeList jump={jump}><Rows ids={h ? ['p', 'q'] : ['p', 't1', 't2', 'q']} /></FakeList>, 800);
    };

    it('toggling back without scrolling returns to the view before hiding, round trip after round trip', async () => {
      const { el, toggle } = await mountSteps();

      toggle(true, stepsHidden);
      expect(el.scrollTop).toBe(450);
      toggle(false, stepsShown);
      expect(el.scrollTop).toBe(800);

      toggle(true, stepsHidden);
      expect(el.scrollTop).toBe(450);
      toggle(false, stepsShown);
      expect(el.scrollTop).toBe(800);
    });

    it('keeps the returned-to step card in place through the re-measuring after it', async () => {
      const { el, toggle } = await mountSteps();
      toggle(true, stepsHidden);
      toggle(false, stepsShown);
      expect(el.scrollTop).toBe(800);

      // t1 gets its real height a frame later (+50): t2 — the card the reader saw the most
      // of — moves down with it, and the view follows it.
      layout = { p: stepsShown.p, t1: { top: 716, height: 350 }, t2: { top: 1082, height: 300 }, q: { top: 1398, height: 100 } };
      act(() => { listCtx!.onLayoutChange(); });
      expect(el.scrollTop).toBe(850);
    });

    it('after the reader scrolls, toggling back picks afresh instead of going back', async () => {
      const { el, toggle } = await mountSteps();
      toggle(true, stepsHidden);
      expect(el.scrollTop).toBe(450);

      fireEvent.wheel(el, { deltaY: -120 });
      el.scrollTop = 430;
      fireEvent.scroll(el);

      toggle(false, stepsShown);
      // q — the last card in view — is held where it was (bottom 386px down), not the old view.
      expect(el.scrollTop).toBe(1062);
    });
  });

  // RU-03.2.1 v2 verify36 #42 잔여 — the collapse (or the held card) caught at an end of the
  // list: the hold cannot put the card where it asked, so the card's place after hiding is
  // where the hold left it, and a hold that ends on the bottom is not the reader going there.
  describe('the hold caught at an end of the list (#42 verify36)', () => {
    const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    /**
     * Like mountAt, but the content ends 50px below the last row and the list follows that
     * end: the view can go no lower than the end, and a scroll to the bottom lands there.
     */
    async function mountClamped(ui: (hidden: boolean) => ReactNode, start: Record<string, Box>, scrollTop: number) {
      layout = { ...start };
      const ref = createRef<MessageAreaHandle>();
      // The content signal (new output) and the steps' state the list renders with.
      let outputs = 0;
      let hiddenNow = false;
      const resizeWatchesFrom = vi.mocked(ResizeObserver).mock.calls.length;
      const utils = render(<MessageArea ref={ref} scrollDependencies={[outputs]}>{ui(false)}</MessageArea>);
      const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
      scroller = el;
      const contentHeight = () => Math.max(...Object.values(layout).map((b) => b.top + b.height)) + 50;
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: contentHeight });
      el.scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions | number) {
        const top = typeof opts === 'number' ? opts : opts?.top ?? 0;
        this.scrollTop = Math.max(0, Math.min(top, contentHeight() - 500));
      }) as typeof el.scrollTo;
      await nextFrame();
      el.scrollTop = scrollTop + 1;
      fireEvent.scroll(el);
      el.scrollTop = scrollTop;
      fireEvent.scroll(el);
      const toggle = (hidden: boolean, next: Record<string, Box>) => {
        act(() => { ref.current!.holdReadingPosition(); });
        layout = next;
        hiddenNow = hidden;
        utils.rerender(<MessageArea ref={ref} scrollDependencies={[outputs]} hideIntermediateSteps={hidden}>{ui(hidden)}</MessageArea>);
      };
      /** The hold's time runs out: its end judges the pinned state from where the view is. */
      const holdEnds = () => act(() => { vi.advanceTimersByTime(1000); });
      /** New output (a content signal) lands and the rows move to `next`. */
      const output = (next: Record<string, Box>) => {
        layout = next;
        outputs += 1;
        utils.rerender(<MessageArea ref={ref} scrollDependencies={[outputs]} hideIntermediateSteps={hiddenNow}>{ui(hiddenNow)}</MessageArea>);
      };
      /** The rows change height with no content signal (a late re-measure): the resize watches see it. */
      const resized = (next: Record<string, Box>) => {
        layout = next;
        const watches = vi.mocked(ResizeObserver).mock.calls.slice(resizeWatchesFrom);
        act(() => { for (const [callback] of watches) callback([], {} as ResizeObserver); });
      };
      return { el, toggle, holdEnds, output, resized };
    }
    const bottomButton = () => screen.queryByRole('button', { name: '최신 메시지로 스크롤' });

    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    // The first turn: a short prompt, then a long run of steps. Only steps are in view.
    const topShown: Record<string, Box> = { p: { top: 0, height: 100 }, t1: { top: 116, height: 300 }, t2: { top: 432, height: 300 }, q: { top: 748, height: 100 } };
    const topHidden: Record<string, Box> = { p: topShown.p, q: { top: 116, height: 100 } };
    const topJump = { nearestKept: (id: string) => (id === 't1' ? { id: 'p', before: true } : null) };
    const topUi = (h: boolean) => <FakeList jump={topJump}><Rows ids={h ? ['p', 'q'] : ['p', 't1', 't2', 'q']} /></FakeList>;

    it('collapsed against the top: toggling back without scrolling returns to the view before hiding', async () => {
      const { el, toggle, holdEnds } = await mountClamped(topUi, topShown, 150);

      toggle(true, topHidden);
      expect(el.scrollTop).toBe(0); // p's bottom cannot go mid-view: the list starts above it
      toggle(false, topShown);
      expect(el.scrollTop).toBe(150);

      // Again, letting the hold end in between (the short content pins the view meanwhile).
      holdEnds();
      toggle(true, topHidden);
      expect(el.scrollTop).toBe(0);
      holdEnds();
      toggle(false, topShown);
      expect(el.scrollTop).toBe(150);
    });

    // The last turn: steps, then a short final answer — the collapse runs into the end.
    const endShown: Record<string, Box> = { p: { top: 500, height: 200 }, t1: { top: 716, height: 300 }, t2: { top: 1032, height: 300 }, q: { top: 1348, height: 100 } };
    const endHidden: Record<string, Box> = { p: endShown.p, q: { top: 716, height: 100 } };
    const endJump = { nearestKept: (id: string) => (id === 't1' ? { id: 'p', before: true } : null) };
    const endUi = (h: boolean) => <FakeList jump={endJump}><Rows ids={h ? ['p', 'q'] : ['p', 't1', 't2', 'q']} /></FakeList>;

    it('collapsed against the bottom, toggled back within the hold: back to the view before hiding', async () => {
      const { el, toggle } = await mountClamped(endUi, endShown, 800);

      toggle(true, endHidden);
      expect(el.scrollTop).toBe(366); // the end of the shorter content
      toggle(false, endShown);
      expect(el.scrollTop).toBe(800);

      toggle(true, endHidden);
      expect(el.scrollTop).toBe(366);
      toggle(false, endShown);
      expect(el.scrollTop).toBe(800);
    });

    it('collapsed against the bottom, toggled back after the hold pinned it: back to the view before hiding', async () => {
      const { el, toggle, holdEnds } = await mountClamped(endUi, endShown, 800);

      toggle(true, endHidden);
      holdEnds();
      // The hold ended on the bottom: pinned there, the bottom button is gone…
      expect(bottomButton()).toBeNull();
      expect(el.scrollTop).toBe(366);

      // …but the reader never went there — the hide took them. Back without scrolling:
      toggle(false, endShown);
      expect(el.scrollTop).toBe(800);
      holdEnds();
      expect(el.scrollTop).toBe(800);
      expect(bottomButton()).not.toBeNull();

      // Round trip after round trip.
      toggle(true, endHidden);
      expect(el.scrollTop).toBe(366);
      holdEnds();
      toggle(false, endShown);
      expect(el.scrollTop).toBe(800);
    });

    it('pinned by the hold, then new output moves the view along the bottom: toggling back keeps the bottom', async () => {
      const { el, toggle, holdEnds, output } = await mountClamped(endUi, endShown, 800);
      toggle(true, endHidden);
      holdEnds();

      // A new reply lands under q (a content signal); the pinned view follows the end.
      output({ ...endHidden, r: { top: 832, height: 400 } });
      expect(el.scrollTop).toBe(782);

      // p moved with it: the bottom is what stays — the end of the grown content.
      toggle(false, { ...endShown, r: { top: 1464, height: 400 } });
      expect(el.scrollTop).toBe(el.scrollHeight - 500);
    });

    // RU-03.2.1 v2 verify42 신규-A — the hold's end judged the view pinned, and the bottom-keeping
    // that pin woke moved the view the last few px to the end: nobody scrolled and nothing new
    // came, so toggling back still returns to the view before hiding.
    describe('the bottom-keeping the hold\'s pin wakes moves the view (verify42 신규-A)', () => {
      // A longer last answer: the collapse stops 20px above the end, inside the pin threshold.
      const nearShown: Record<string, Box> = { ...endShown, q: { top: 1348, height: 204 } };
      const nearHidden: Record<string, Box> = { p: endShown.p, q: { top: 716, height: 204 } };

      it('collapsed just above the end, the pin follows the end: toggling back returns to the view before hiding', async () => {
        const { el, toggle, holdEnds } = await mountClamped(endUi, nearShown, 800);

        toggle(true, nearHidden);
        expect(el.scrollTop).toBe(450); // p's bottom mid-view, 20px above the end
        holdEnds(); // pinned: following the bottom takes the last 20px
        expect(el.scrollTop).toBe(470);
        holdEnds(); // that scroll's command ends
        expect(bottomButton()).toBeNull();

        toggle(false, nearShown);
        expect(el.scrollTop).toBe(800);
        holdEnds();
        expect(el.scrollTop).toBe(800);
        expect(bottomButton()).not.toBeNull();
      });

      it('collapsed against the end, rows grow with no new output and the resize watch follows: back to the view before hiding', async () => {
        const { el, toggle, holdEnds, resized } = await mountClamped(endUi, endShown, 800);
        // The resize watch writes the bottom straight to scrollTop: clamp it as a browser does.
        let top = el.scrollTop;
        Object.defineProperty(el, 'scrollTop', {
          configurable: true,
          get: () => top,
          set: (v: number) => { top = Math.max(0, Math.min(v, el.scrollHeight - 500)); },
        });

        toggle(true, endHidden);
        holdEnds();
        holdEnds();
        expect(el.scrollTop).toBe(366);

        // q takes its real height (+30) a moment later: the pinned view follows the end.
        resized({ p: endShown.p, q: { top: 716, height: 130 } });
        expect(el.scrollTop).toBe(396);

        toggle(false, { ...endShown, q: { top: 1348, height: 130 } });
        expect(el.scrollTop).toBe(800);
      });

      it('collapsed just above the end, then new output: toggling back keeps the bottom', async () => {
        const { el, toggle, holdEnds, output } = await mountClamped(endUi, nearShown, 800);
        toggle(true, nearHidden);
        holdEnds();
        holdEnds();

        output({ ...nearHidden, r: { top: 936, height: 400 } });
        expect(el.scrollTop).toBe(886);

        toggle(false, { ...nearShown, r: { top: 1568, height: 400 } });
        expect(el.scrollTop).toBe(el.scrollHeight - 500);
      });

      // RU-03.2.1 v2 verify43 신규-A — the pin the hold took the view to is let go by a scroll
      // with no input mark (a find-in-page jump, a Tab focus scroll): the view left the bottom,
      // so toggling back keeps where the reader now is instead of jumping back.
      it('collapsed just above the end, then a scroll with no input mark lets go of the bottom: toggling back stays put', async () => {
        const { el, toggle, holdEnds } = await mountClamped(endUi, nearShown, 800);
        toggle(true, nearHidden);
        holdEnds();
        holdEnds();
        expect(el.scrollTop).toBe(470);
        expect(bottomButton()).toBeNull();

        // Find-in-page takes the view up: no wheel, key or press marks it.
        el.scrollTop = 300;
        fireEvent.scroll(el);
        expect(bottomButton()).not.toBeNull();

        toggle(false, nearShown);
        expect(el.scrollTop).toBe(300);
      });
    });

    // RU-03.2.1 v2 verify37 신규-A — the hide took the reader to an end of the list, then they
    // scrolled away and came back to exactly that end themselves: they scrolled in between,
    // so toggling back does not return to the view before hiding.
    describe('the reader leaves the end the hide took them to and comes back (verify37 신규-A)', () => {
      const wheelTo = (el: HTMLElement, top: number) => {
        fireEvent.wheel(el, { deltaY: top < el.scrollTop ? -120 : 120 });
        el.scrollTop = top;
        fireEvent.scroll(el);
      };

      it('collapsed against the bottom, wheeled up and back down to the end: toggling back keeps the bottom', async () => {
        const { el, toggle, holdEnds } = await mountClamped(endUi, endShown, 800);
        toggle(true, endHidden);
        holdEnds();
        expect(el.scrollTop).toBe(366);

        wheelTo(el, 200);
        expect(bottomButton()).not.toBeNull();
        wheelTo(el, 366);
        expect(bottomButton()).toBeNull();

        toggle(false, endShown);
        expect(el.scrollTop).toBe(el.scrollHeight - 500); // the end held: the view follows the grown end (#43)
        holdEnds();
        expect(bottomButton()).toBeNull();
      });

      it('collapsed against the bottom, wheeled up and back with the bottom button: toggling back keeps the bottom', async () => {
        const { el, toggle, holdEnds } = await mountClamped(endUi, endShown, 800);
        toggle(true, endHidden);
        holdEnds();

        wheelTo(el, 200);
        fireEvent.click(bottomButton()!);
        holdEnds(); // the smooth scroll's command ends
        expect(el.scrollTop).toBe(366);
        expect(bottomButton()).toBeNull();

        toggle(false, endShown);
        expect(el.scrollTop).toBe(el.scrollHeight - 500);
        holdEnds();
        expect(bottomButton()).toBeNull();
      });

      it('collapsed against the top, wheeled down and back with Home: toggling back picks afresh', async () => {
        // A long answer q under the steps, so the collapsed list still scrolls.
        const shownLong: Record<string, Box> = { ...topShown, q: { top: 748, height: 900 } };
        const hiddenLong: Record<string, Box> = { p: topShown.p, q: { top: 116, height: 900 } };
        const { el, toggle, holdEnds } = await mountClamped(topUi, shownLong, 150);
        toggle(true, hiddenLong);
        expect(el.scrollTop).toBe(0);
        holdEnds();

        wheelTo(el, 120);
        fireEvent.keyDown(el, { key: 'Home' });
        el.scrollTop = 0;
        fireEvent.scroll(el);

        toggle(false, shownLong);
        // q — in view at the top — stays where it is, not the view before hiding (150).
        expect(el.scrollTop).toBe(632);
      });
    });

    it('a held card pushed down by the shrinking end (steps below it hidden): back to the view before hiding', async () => {
      // Reading b and c; two steps and a short last message below them.
      const shownEnd: Record<string, Box> = {
        b: { top: 780, height: 120 }, c: { top: 916, height: 100 },
        t1: { top: 1032, height: 100 }, t2: { top: 1148, height: 100 }, e: { top: 1264, height: 100 },
      };
      const hiddenEnd: Record<string, Box> = { b: shownEnd.b, c: shownEnd.c, e: { top: 1032, height: 100 } };
      const ui = (h: boolean) => <FakeList><Rows ids={h ? ['b', 'c', 'e'] : ['b', 'c', 't1', 't2', 'e']} /></FakeList>;
      const { el, toggle, holdEnds } = await mountClamped(ui, shownEnd, 800);

      toggle(true, hiddenEnd);
      expect(el.scrollTop).toBe(682); // c cannot stay put: the content now ends sooner
      toggle(false, shownEnd);
      expect(el.scrollTop).toBe(800);

      toggle(true, hiddenEnd);
      holdEnds();
      toggle(false, shownEnd);
      expect(el.scrollTop).toBe(800);
    });
  });

  it('places a card the change moved out of the mounted rows from the list layout', async () => {
    layout = { ...shown };
    const jump = { spanOf: (id: string) => (id === 'c' ? { start: 2900, end: 3000 } : null) };
    const { el, toggle } = await mountAt((h) => <FakeList jump={jump}><Rows ids={h ? ['b'] : ids(false)} /></FakeList>, 800);

    // After the change c is not rendered (virtualized out); the list knows where it is.
    toggle(true, { b: shown.b });

    // c's bottom edge (3000) goes back to 216px down the view.
    expect(el.scrollTop).toBe(2784);
  });

  it('tells scroll listeners at once, so the list never re-measures from an old scroll position', async () => {
    layout = { a: { top: 650, height: 200 }, b: { top: 870, height: 150 }, t: { top: 1036, height: 100 }, c: { top: 1152, height: 100 } };
    const { el, toggle } = await mountAt((h) => <Rows ids={h ? ['a', 'b', 'c'] : ['a', 'b', 't', 'c']} />, 800);
    const heard: number[] = [];
    el.addEventListener('scroll', () => heard.push(el.scrollTop));

    toggle(true, { a: layout.a, b: layout.b, c: { top: 1036, height: 100 } });

    // Heard inside the toggle's own commit — before any frame — at the corrected position.
    expect(heard).toContain(684);
  });

  it('keeps the card in place through later re-measuring, until the reader scrolls', async () => {
    layout = { ...shown };
    const { el, toggle } = await mountAt((h) => <FakeList><Rows ids={ids(h)} /></FakeList>, 800);
    toggle(true, hidden);
    expect(el.scrollTop).toBe(800);

    // A row above c gets its real height a frame later (+50); the list reports the change.
    layout = { b: { top: 780, height: 170 }, c: { top: 966, height: 100 }, e: { top: 1082, height: 100 } };
    act(() => { listCtx!.onLayoutChange(); });
    expect(el.scrollTop).toBe(850);

    // The reader scrolls (a wheel notch, then its scroll): the hold ends, and the next
    // re-measure no longer moves the view.
    fireEvent.wheel(el, { deltaY: -120 });
    el.scrollTop = 830;
    fireEvent.scroll(el);
    layout = { b: { top: 780, height: 220 }, c: { top: 1016, height: 100 }, e: { top: 1132, height: 100 } };
    act(() => { listCtx!.onLayoutChange(); });
    expect(el.scrollTop).toBe(830);
  });

  // RU-03.2.1 v2 verify10 #19 — just outside the pin threshold (101px from the bottom), the
  // list settling around a held card writes the scroll position outside the hold (the
  // browser clamping to the shorter content, the virtualizer's re-measure correction).
  describe('next to the bottom (verify10 #19)', () => {
    const S = 4000;
    // Hiding the step above c moves c and d up 116px; the content shrinks with them.
    const shownAt: Record<string, Box> = {
      a: { top: S - 150, height: 200 }, b: { top: S + 70, height: 150 }, t: { top: S + 236, height: 100 },
      c: { top: S + 352, height: 100 }, d: { top: S + 468, height: 300 },
    };
    const hiddenAt: Record<string, Box> = { a: shownAt.a, b: shownAt.b, c: { top: S + 236, height: 100 }, d: { top: S + 352, height: 300 } };
    const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    async function mountNearBottom() {
      const ref = createRef<MessageAreaHandle>();
      let contentHeight = S + 601; // the view (500px) ends 101px above the content's end
      const ui = (h: boolean) => <FakeList><Rows ids={h ? ['a', 'b', 'c', 'd'] : ['a', 'b', 't', 'c', 'd']} /></FakeList>;
      layout = { ...shownAt };
      const utils = render(<MessageArea ref={ref}>{ui(false)}</MessageArea>);
      const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
      scroller = el;
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentHeight });
      await nextFrame();
      el.scrollTop = S + 101;
      fireEvent.scroll(el);
      el.scrollTop = S;
      fireEvent.scroll(el);
      const toggle = (hidden: boolean) => {
        act(() => { ref.current!.holdReadingPosition(); });
        layout = hidden ? hiddenAt : shownAt;
        contentHeight += hidden ? -116 : 116;
        utils.rerender(<MessageArea ref={ref} hideIntermediateSteps={hidden}>{ui(hidden)}</MessageArea>);
      };
      /** A write outside the hold: the view lands `distance` px from the content's end. */
      const settleTo = (distance: number) => {
        el.scrollTop = contentHeight - 500 - distance;
        fireEvent.scroll(el);
      };
      /** Rows re-measured taller: the content grows. */
      const grow = (px: number) => { contentHeight += px; };
      return { el, ref, toggle, settleTo, grow };
    }

    it('a write the list makes during the hold does not pin the reader — the next toggle still holds the card', async () => {
      const { el, toggle, settleTo } = await mountNearBottom();

      toggle(true);
      expect(el.scrollTop).toBe(S - 116);
      await nextFrame(); // the hold's own write is no longer guarded
      settleTo(40); // the browser's end clamp lands inside the threshold…
      act(() => { listCtx!.onLayoutChange(); }); // …and the hold puts the card back
      expect(el.scrollTop).toBe(S - 116);

      toggle(false);
      // The card is held again: the view goes back to where the round trip began.
      expect(el.scrollTop).toBe(S);
    });

    it('when the hold ends, the pinned state is judged again from where the view is', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40); // settled inside the threshold, and the hold has nothing more to put back
        expect(scrollTo).not.toHaveBeenCalled(); // not judged during the hold

        act(() => { vi.advanceTimersByTime(1000); });

        // Judged at the hold's end: at the bottom now, so the view follows the bottom again.
        expect(scrollTo).toHaveBeenCalledWith({ top: el.scrollHeight, behavior: 'smooth' });
      } finally {
        vi.useRealTimers();
      }
    });

    // RU-03.2.1 v2 verify11 신규-붙잡기끝 — the hold ends by other ways than its timer; each
    // judges the pinned state again too.
    it('ended by an input that does not scroll (a click), the pinned state is judged again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);
        act(() => { fireEvent.pointerDown(el); }); // ends the hold, no scroll follows
        act(() => { fireEvent.pointerUp(el); });
        await nextFrame();
        await nextFrame();

        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo).toHaveBeenCalledWith({ top: el.scrollHeight, behavior: 'smooth' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('ended by a layout pass past its deadline, the pinned state is judged again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const realNow = performance.now.bind(performance);
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);
        // The timer runs a little late; a layout pass lands in between, past the deadline.
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + 5000);
        act(() => { listCtx!.onLayoutChange(); });
        nowSpy.mockRestore();

        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo).toHaveBeenCalledWith({ top: el.scrollHeight, behavior: 'smooth' });
      } finally {
        vi.useRealTimers();
      }
    });

    // RU-03.2.1 v2 verify12 신규-입력재판정 — an input that scrolls ends the hold before its
    // own scroll arrives; the view it is about to leave must not pin the reader (pinning
    // starts the follow-the-bottom scroll, whose guard then keeps the reader's scroll unjudged).
    const scrollingInputs: Array<[string, (el: HTMLElement) => void, boolean]> = [
      ['a scroll key', (el) => fireEvent.keyDown(el, { key: 'PageUp' }), false],
      ['a wheel notch', (el) => fireEvent.wheel(el, { deltaY: -120 }), false],
      // The press on the scrollbar may sit still a while before the drag moves the view.
      ['a scrollbar drag', (el) => fireEvent.pointerDown(el), true],
    ];
    it.each(scrollingInputs)('ended by %s that scrolls up, the reader is not pulled down nor pinned', async (_, input, isPress) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);

        act(() => { input(el); });
        if (isPress) { await nextFrame(); await nextFrame(); }
        expect(scrollTo).not.toHaveBeenCalled();

        // The input's own scroll: 600px up.
        act(() => {
          el.scrollTop -= 600;
          fireEvent.scroll(el);
          if (isPress) fireEvent.pointerUp(el);
          fireEvent(el, new Event('scrollend'));
        });
        await nextFrame();
        await nextFrame();
        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '최신 메시지로 스크롤' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    // RU-03.2.1 v2 verify13 — one command slot: whatever the app does to the view during the
    // hold replaces the hold, and the scroll the reader's input brings is what judges.
    it('a click that jumps to a card above during the hold: the jump wins, and the reader is not pinned (신규-점프중판정)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, ref, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);

        // The click on "go to card": press, release, then its handler starts a smooth jump to a.
        act(() => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
        await act(async () => { await ref.current!.scrollToElement('a', { block: 'center', smooth: true }); });
        const target = (scrollTo.mock.calls.at(-1)![0] as ScrollToOptions).top!;
        await nextFrame();
        await nextFrame();
        await nextFrame();
        // The jump arrives.
        act(() => {
          el.scrollTop = target;
          fireEvent.scroll(el);
          fireEvent(el, new Event('scrollend'));
        });
        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo.mock.calls.at(-1)![0]).toEqual({ top: target, behavior: 'smooth' });
        expect(screen.getByRole('button', { name: '최신 메시지로 스크롤' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    // RU-03.2.3 v2 verify22 #24 — right after the toggle the rows above re-measure while the
    // jump is on its way: the list's instant correction write stops a smooth scroll where it
    // is. The jump re-aims at where its target now is and judges only once it is there — not
    // at the stopping point inside the threshold (which pinned and pulled the view down).
    it('rows above re-measured during the jump: the jump re-aims and lands, and the reader is not pinned (#24)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, ref, toggle, settleTo, grow } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);

        act(() => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
        await act(async () => { await ref.current!.scrollToElement('a', { block: 'center', smooth: true }); });
        const firstTarget = (scrollTo.mock.calls.at(-1)![0] as ScrollToOptions).top!;

        // Before it arrives, a row above grows 60px: everything below moves down, the list's
        // correction writes the position at once (stopping the smooth scroll), then tells
        // of the new layout; the stopped scroll ends.
        layout = Object.fromEntries(Object.entries(layout).map(([id, box]) => [id, { ...box, top: box.top + 60 }]));
        act(() => {
          grow(60);
          el.scrollTop += 60;
          fireEvent.scroll(el);
          listCtx!.onLayoutChange();
          fireEvent(el, new Event('scrollend'));
        });
        const target = (scrollTo.mock.calls.at(-1)![0] as ScrollToOptions).top!;
        // ① aimed again, at where the card is now.
        expect(target).toBe(firstTarget + 60);
        expect(scrollTo.mock.calls.at(-1)![0]).toEqual({ top: target, behavior: 'smooth' });

        // The re-aimed jump arrives.
        act(() => {
          el.scrollTop = target;
          fireEvent.scroll(el);
          fireEvent(el, new Event('scrollend'));
        });
        act(() => { vi.advanceTimersByTime(1000); });

        // ② not pinned — the bottom button shows; ③ nothing headed for the bottom.
        expect(screen.getByRole('button', { name: '최신 메시지로 스크롤' })).toBeInTheDocument();
        expect(scrollTo.mock.calls.some(([opts]) => (opts as ScrollToOptions).top! >= el.scrollHeight - 500)).toBe(false);
        expect(el.scrollTop).toBe(target);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the bottom button pressed during the hold: a later layout pass does not take the view back to the card', async () => {
      const { el, toggle } = await mountNearBottom();
      el.scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions | number) {
        if (typeof opts === 'object' && opts?.top !== undefined) this.scrollTop = Math.min(opts.top, this.scrollHeight - 500);
      }) as unknown as typeof el.scrollTo;
      toggle(true);
      await nextFrame();
      const bottom = el.scrollHeight - 500;

      fireEvent.click(screen.getByRole('button', { name: '최신 메시지로 스크롤' }));
      expect(el.scrollTop).toBe(bottom);
      act(() => { listCtx!.onLayoutChange(); }); // a batch of re-measured rows

      // Pinned, and at the bottom: the two agree.
      expect(el.scrollTop).toBe(bottom);
      expect(screen.queryByRole('button', { name: '최신 메시지로 스크롤' })).not.toBeInTheDocument();
    });

    it('a thinking-block correction during the hold ends the hold and is judged where it lands', async () => {
      const { el, ref, toggle } = await mountNearBottom();
      const scrollTo = vi.fn();
      el.scrollTo = scrollTo as typeof el.scrollTo;
      toggle(true);
      await nextFrame();
      expect(el.scrollTop).toBe(S - 116);

      // A thinking block below the card opens: the correction keeps the toggled row in place.
      act(() => { ref.current!.adjustScrollBy(30); });
      act(() => { listCtx!.onLayoutChange(); });
      expect(el.scrollTop).toBe(S - 86); // not taken back to the held card

      await nextFrame();
      // 71px from the end — inside the threshold: pinned, so the view follows the bottom.
      expect(scrollTo).toHaveBeenCalledWith({ top: el.scrollHeight, behavior: 'smooth' });
    });

    it('a scroll key whose first scroll event comes frames late does not pull the reader down', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(40);

        act(() => { fireEvent.keyDown(el, { key: 'PageUp' }); });
        for (let i = 0; i < 4; i++) await nextFrame();
        expect(scrollTo).not.toHaveBeenCalled();

        act(() => {
          el.scrollTop -= 600;
          fireEvent.scroll(el);
          fireEvent(el, new Event('scrollend'));
        });
        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '최신 메시지로 스크롤' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a wheel stuck at the end (no scroll follows): the hold ends on time and judges', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, settleTo } = await mountNearBottom();
        const scrollTo = vi.fn();
        el.scrollTo = scrollTo as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        settleTo(0);

        act(() => { fireEvent.wheel(el, { deltaY: 120 }); });
        expect(scrollTo).not.toHaveBeenCalled();
        act(() => { vi.advanceTimersByTime(1000); });

        expect(scrollTo).toHaveBeenCalledWith({ top: el.scrollHeight, behavior: 'smooth' });
      } finally {
        vi.useRealTimers();
      }
    });

    // RU-03.2.1 v2 verify14 신규-남은입력표지 — an input that scrolls nothing in the list
    // leaves no mark behind, so the list settling during a later hold stays the hold's.
    const inside = (el: HTMLElement, child: HTMLElement) => {
      el.querySelector('[data-message-id="a"]')!.appendChild(child);
      return child;
    };
    const inertInputs: Array<[string, (el: HTMLElement) => void]> = [
      ['a wheel an open thinking block inside the list takes', (el) => {
        const block = document.createElement('div');
        block.style.overflowY = 'auto';
        Object.defineProperty(block, 'clientHeight', { configurable: true, value: 384 });
        Object.defineProperty(block, 'scrollHeight', { configurable: true, value: 1200 });
        block.scrollTop = 200;
        fireEvent.wheel(inside(el, block), { deltaY: -120 });
      }],
      ['a pinch (ctrl + wheel)', (el) => fireEvent.wheel(el, { deltaY: -120, ctrlKey: true })],
      ['a copy key', (el) => fireEvent.keyDown(el, { key: 'c', ctrlKey: true })],
      ['an arrow key in a text field inside the list', (el) => {
        fireEvent.keyDown(inside(el, document.createElement('textarea')), { key: 'ArrowUp' });
      }],
      ['Space on a button inside the list', (el) => {
        fireEvent.keyDown(inside(el, document.createElement('button')), { key: ' ' });
      }],
      // jsdom has no PointerEvent: a mouse event of that type carries the button.
      ['a secondary-button press', (el) => fireEvent(el, new MouseEvent('pointerdown', { bubbles: true, button: 2 }))],
      ['a press that opens the context menu', (el) => { fireEvent.pointerDown(el); fireEvent.contextMenu(el); }],
    ];
    it.each(inertInputs)('after %s, the list settling during the next hold is still the hold\'s', async (_, input) => {
      const { el, toggle, settleTo } = await mountNearBottom();
      act(() => { input(el); });

      toggle(true);
      expect(el.scrollTop).toBe(S - 116);
      await nextFrame();
      settleTo(40); // a write outside the hold…
      act(() => { listCtx!.onLayoutChange(); }); // …and the hold puts the card back
      expect(el.scrollTop).toBe(S - 116);
    });
  });

  // RU-03.2.3 v2 verify23 신규-nearest왕복 — a smooth 'nearest' jump to a row taller than the
  // view: aligned by one edge, the row reaches past the other, and measured again 'nearest'
  // answered that other edge — the jump went to and fro until its retries ran out. The edge
  // is picked once, when the jump starts.
  const tallRow: Array<[string, number, number]> = [
    // [which edge is out of view, scroll position at the start, where the jump goes]
    ['its top edge above the view', 1600, 1000],
    ['its bottom edge below the view', 700, 1400],
  ];
  it.each(tallRow)('a smooth nearest jump to a row taller than the view, %s, scrolls once and ends', async (_, from, to) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // The view is 500px; the row is 900px, from 1000 in the content.
      layout = { big: { top: 1000, height: 900 } };
      const { el, ref } = await mountAt(() => <FakeList><Rows ids={['big']} /></FakeList>, from);
      const scrollTo = vi.fn();
      el.scrollTo = scrollTo as typeof el.scrollTo;

      await act(async () => { await ref.current!.scrollToElement('big', { block: 'nearest', smooth: true }); });
      // The jump arrives; the list then places its rows again.
      act(() => {
        el.scrollTop = to;
        fireEvent.scroll(el);
        fireEvent(el, new Event('scrollend'));
      });
      act(() => { listCtx!.onLayoutChange(); });
      act(() => { vi.advanceTimersByTime(1000); });

      // One scroll, to the edge picked at the start — not on to the row's other edge.
      expect(scrollTo.mock.calls).toEqual([[{ top: to, behavior: 'smooth' }]]);
      expect(el.scrollTop).toBe(to);
    } finally {
      vi.useRealTimers();
    }
  });

  // RU-03.2.1 v2 verify14 신규-남은입력표지 — the hold's write, heard back from the browser a
  // frame later, is the hold's even while the reader's input still waits for its scroll.
  it('the hold\'s own write heard back does not end it, even right after an input; the input\'s scroll does', async () => {
    layout = { ...shown };
    const { el, toggle } = await mountAt((h) => <FakeList><Rows ids={ids(h)} /></FakeList>, 800);
    fireEvent.keyDown(el, { key: 'PageUp' }); // its scroll has not come yet
    toggle(true, hidden);

    layout = { b: { top: 780, height: 170 }, c: { top: 966, height: 100 }, e: { top: 1082, height: 100 } };
    act(() => { listCtx!.onLayoutChange(); });
    expect(el.scrollTop).toBe(850);
    fireEvent.scroll(el); // the browser's scroll event for that write
    layout = { b: { top: 780, height: 220 }, c: { top: 1016, height: 100 }, e: { top: 1132, height: 100 } };
    act(() => { listCtx!.onLayoutChange(); });
    expect(el.scrollTop).toBe(900);

    // The key's own scroll ends the hold: the next re-measure no longer moves the view.
    el.scrollTop = 600;
    fireEvent.scroll(el);
    layout = { b: { top: 780, height: 270 }, c: { top: 1066, height: 100 }, e: { top: 1182, height: 100 } };
    act(() => { listCtx!.onLayoutChange(); });
    expect(el.scrollTop).toBe(600);
  });

  it('pinned to the bottom, the bottom is what stays', async () => {
    const ref = createRef<MessageAreaHandle>();
    const { container, rerender } = render(<MessageArea ref={ref}><Rows ids={['a', 't', 'b']} /></MessageArea>);
    const el = container.querySelector('[tabindex="0"]') as HTMLElement;
    scroller = el;
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2000 });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    el.scrollTop = 1500;
    layout = { a: { top: 1600, height: 100 }, t: { top: 1716, height: 100 }, b: { top: 1832, height: 100 } };

    act(() => { ref.current!.holdReadingPosition(); });
    layout = { a: { top: 1700, height: 100 }, b: { top: 1832, height: 100 } };
    rerender(<MessageArea ref={ref} hideIntermediateSteps><Rows ids={['a', 'b']} /></MessageArea>);

    expect(el.scrollTop).toBe(1500);
  });

  // RU-03.2.1 v2 #43 — a conversation loaded from history, pinned to the bottom: toggled
  // off, the rows coming back are measured for the first time and the list corrects the
  // position from its old copy of it (a write nobody commanded, thousands of px up). Left
  // to the resize watch, that write let go of the bottom; the bottom is held like a card.
  describe('pinned to the bottom in a list that corrects from an old position (#43)', () => {
    const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const button = () => screen.queryByRole('button', { name: '최신 메시지로 스크롤' });

    async function mountAtBottom() {
      const ref = createRef<MessageAreaHandle>();
      let contentHeight = 3688;
      layout = { a: { top: 100, height: 100 }, t: { top: 216, height: 2490 }, b: { top: 3500, height: 100 } };
      const ui = (h: boolean) => <FakeList><Rows ids={h ? ['a', 'b'] : ['a', 't', 'b']} /></FakeList>;
      const utils = render(<MessageArea ref={ref}>{ui(false)}</MessageArea>);
      const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
      scroller = el;
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentHeight });
      await nextFrame();
      el.scrollTop = contentHeight - 500;
      fireEvent.scroll(el);
      const toggle = (hidden: boolean) => {
        act(() => { ref.current!.holdReadingPosition(); });
        contentHeight = hidden ? 1198 : 3358;
        // The browser clips the position to the shorter content.
        if (el.scrollTop > contentHeight - 500) el.scrollTop = contentHeight - 500;
        utils.rerender(<MessageArea ref={ref} hideIntermediateSteps={hidden}>{ui(hidden)}</MessageArea>);
      };
      /** The list's correction from its old copy of the position: a write outside any command. */
      const listCorrects = () => {
        el.scrollTop = contentHeight - 500 - 2000;
        fireEvent.scroll(el);
        act(() => { listCtx!.onLayoutChange(); });
      };
      return { el, ref, toggle, listCorrects, bottom: () => contentHeight - 500 };
    }

    it('hidden and shown again: the list\'s correction is put back on the bottom, which stays pinned', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, listCorrects, bottom } = await mountAtBottom();
        el.scrollTo = vi.fn() as typeof el.scrollTo;
        toggle(true);
        await nextFrame();
        toggle(false);
        expect(el.scrollTop).toBe(bottom()); // the toggle's own commit writes the end

        listCorrects();
        expect(el.scrollTop).toBe(bottom());
        expect(button()).not.toBeInTheDocument();

        // The hold ends at the bottom and judges from there: still pinned.
        act(() => { vi.advanceTimersByTime(1000); });
        await nextFrame();
        expect(el.scrollTop).toBe(bottom());
        expect(button()).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('moved off the bottom by a write right before the hold ends: the end writes the bottom again before judging', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { el, toggle, bottom } = await mountAtBottom();
        el.scrollTo = vi.fn() as typeof el.scrollTo;
        toggle(false);
        await nextFrame();
        el.scrollTop = bottom() - 2000; // a write the hold has not put back yet
        fireEvent.scroll(el);

        act(() => { vi.advanceTimersByTime(1000); });
        await nextFrame();

        expect(el.scrollTop).toBe(bottom());
        expect(button()).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('the reader wheels up during the hold: the hold ends and the reader is let go of the bottom', async () => {
      const { el, toggle, bottom } = await mountAtBottom();
      el.scrollTo = vi.fn() as typeof el.scrollTo;
      toggle(false);
      await nextFrame();

      act(() => { fireEvent.wheel(el, { deltaY: -120 }); });
      el.scrollTop = bottom() - 600;
      fireEvent.scroll(el);
      act(() => { listCtx!.onLayoutChange(); });

      expect(el.scrollTop).toBe(bottom() - 600); // not taken back down
      expect(button()).toBeInTheDocument();
    });

    it('a jump during the hold replaces it: a later layout pass does not take the view back to the bottom', async () => {
      const { el, ref, toggle } = await mountAtBottom();
      el.scrollTo = vi.fn() as typeof el.scrollTo;
      toggle(false);
      await nextFrame();

      await act(async () => { await ref.current!.scrollToElement('a', { block: 'start' }); });
      const landed = el.scrollTop;
      expect(landed).toBe(100);
      act(() => { listCtx!.onLayoutChange(); });

      expect(el.scrollTop).toBe(landed);
    });

    // RU-03.2.1 v2 verify40 신규-A — the hold's aim is the end: while it stands, the end
    // moving (a reply streaming in below the history list, the input box growing) is
    // followed, not left below the view until the hold ends a second later.
    describe('the end moves while the bottom is held (verify40 신규-A)', () => {
      const parts = (n: number): StreamingSegment[] =>
        Array.from({ length: n }, (_, i) => ({ type: 'text', content: `part ${i}` }));

      async function mountStreaming() {
        const ref = createRef<MessageAreaHandle>();
        let contentHeight = 3688;
        let viewHeight = 500;
        layout = { a: { top: 100, height: 100 }, t: { top: 216, height: 2490 }, b: { top: 3500, height: 100 } };
        const ui = (h: boolean, n: number) => (
          <MessageArea ref={ref} hideIntermediateSteps={h} streamingSegments={parts(n)} isStreaming>
            <FakeList><Rows ids={h ? ['a', 'b'] : ['a', 't', 'b']} /></FakeList>
          </MessageArea>
        );
        const RO = ResizeObserver as unknown as ReturnType<typeof vi.fn>;
        const seen = RO.mock.calls.length;
        const utils = render(ui(false, 1));
        const el = utils.container.querySelector('[tabindex="0"]') as HTMLElement;
        scroller = el;
        el.scrollTo = vi.fn() as typeof el.scrollTo;
        Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => viewHeight });
        Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => contentHeight });
        await nextFrame();
        el.scrollTop = contentHeight - viewHeight;
        fireEvent.scroll(el);
        let hidden = false;
        let n = 1;
        const toggle = (h: boolean) => {
          act(() => { ref.current!.holdReadingPosition(); });
          hidden = h;
          contentHeight = h ? 1198 : 3358;
          if (el.scrollTop > contentHeight - viewHeight) el.scrollTop = contentHeight - viewHeight;
          utils.rerender(ui(h, n));
        };
        /** One more chunk of the reply: the streaming area (outside the history list) grows. */
        const chunk = (grows: number) => {
          n += 1;
          contentHeight += grows;
          utils.rerender(ui(hidden, n));
        };
        /** The input box grows a line: the view gets shorter; the container's resize watch hears it. */
        const inputGrows = (by: number) => {
          viewHeight -= by;
          const i = RO.mock.calls.findIndex((_, k) => k >= seen
            && (RO.mock.results[k].value as { observe: ReturnType<typeof vi.fn> }).observe.mock.calls.some(([t]) => t === el));
          act(() => { (RO.mock.calls[i][0] as () => void)(); });
        };
        return { el, toggle, chunk, inputGrows, bottom: () => contentHeight - viewHeight };
      }

      it('a chunk streams in right after the toggle: the view follows the new end, no bottom button', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const { el, toggle, chunk, bottom } = await mountStreaming();
          toggle(true);
          expect(el.scrollTop).toBe(bottom());

          chunk(300);
          expect(el.scrollTop).toBe(bottom()); // not left 300px above the new end
          expect(button()).not.toBeInTheDocument();

          act(() => { vi.advanceTimersByTime(1000); });
          await nextFrame();
          expect(el.scrollTop).toBe(bottom());
          expect(button()).not.toBeInTheDocument();
        } finally {
          vi.useRealTimers();
        }
      });

      it('the input box grows during the hold: the view keeps the end in sight', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const { el, toggle, inputGrows, bottom } = await mountStreaming();
          toggle(true);
          inputGrows(48);
          expect(el.scrollTop).toBe(bottom());
          expect(button()).not.toBeInTheDocument();
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });
});
