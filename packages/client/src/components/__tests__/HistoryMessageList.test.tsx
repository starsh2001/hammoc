/**
 * HistoryMessageList Tests
 * [Source: Story 57.4 - Task 2.8, 5.6]
 *
 * Render isolation (a streaming chunk, a one-message turn-end diff and an
 * earlier-page prepend re-render only what changed) and the virtualized jump
 * (a loaded-but-unmounted target is reached through the list's index jump).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { createRef, useMemo } from 'react';
import type { HistoryMessage } from '@hammoc/shared';
import { MessageArea, type MessageAreaHandle } from '../MessageArea';
import { HistoryMessageList, HistoryMessageRow } from '../HistoryMessageList';
import type { Virtualizer } from '@tanstack/react-virtual';
import { useChatStore } from '../../stores/chatStore';
import { useMessageStore } from '../../stores/messageStore';
import { computeTurnGroups } from '../../utils/messageTree';
import i18n from '../../i18n';

const { bubbleRenders } = vi.hoisted(() => ({ bubbleRenders: new Map<string, number>() }));

// Counting stand-in: every render of a bubble is one tick for its message id.
// The list's virtualizer, as the list built it last (RU-03.2.3 v2 verify22 #24 reads its
// size-correction rule). The real hook, only remembered.
const lastVirtualizer = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>();
  return {
    ...actual,
    useVirtualizer: ((options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const v = actual.useVirtualizer(options);
      lastVirtualizer.current = v;
      return v;
    }) as typeof actual.useVirtualizer,
  };
});

vi.mock('../MessageBubble', () => ({
  MessageBubble: ({ message, onFork }: { message: { id: string; content: string }; onFork?: unknown }) => {
    bubbleRenders.set(message.id, (bubbleRenders.get(message.id) ?? 0) + 1);
    return <div data-testid={`bubble-${message.id}`} data-forkable={onFork ? '' : undefined}>{message.content}</div>;
  },
}));

vi.mock('../ToolCallCard', () => ({
  ToolCallCard: ({ message, turnInProgress }: { message: { id: string }; turnInProgress?: boolean }) => (
    <div data-tool-card="" data-turn-in-progress={turnInProgress ? '' : undefined}>{message.id}</div>
  ),
}));

vi.stubGlobal('ResizeObserver', vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() })));

const NO_SUPERSEDED = new Set<string>();
const noop = () => {};

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const userMsg = (n: number): HistoryMessage => ({ id: uuid(n), type: 'user', content: `question ${n}`, timestamp: '2026-10-03T00:00:00.000Z', parentId: n > 1 ? uuid(n - 1) : undefined });
const assistantMsg = (n: number): HistoryMessage => ({ id: uuid(n), type: 'assistant', content: `answer ${n}`, timestamp: '2026-10-03T00:00:00.000Z', parentId: uuid(n - 1) });
const toolMsg = (n: number, toolId: string): HistoryMessage => ({
  id: `${uuid(n)}-tool-${toolId}`, type: 'tool_use', content: '', toolName: 'Bash', toolInput: {}, timestamp: '2026-10-03T00:00:00.000Z', parentId: uuid(n - 1),
});

/** One user + one assistant group per turn. */
function conversation(turns: number, from = 1): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (let i = 0; i < turns; i++) {
    const n = from + i * 2;
    out.push(userMsg(n), assistantMsg(n + 1));
  }
  return out;
}

/** The page's wiring, minus the page: messages from the store, chunks read by MessageArea itself. */
function Harness({ areaRef, hideIntermediateSteps = false, onLoadEarlier }: { areaRef?: React.Ref<MessageAreaHandle>; hideIntermediateSteps?: boolean; onLoadEarlier?: () => void }) {
  const messages = useMessageStore((s) => s.messages);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const turnGroups = useMemo(() => computeTurnGroups(messages), [messages]);
  return (
    <MessageArea
      ref={areaRef}
      isStreaming={isStreaming}
      scrollDependencies={[messages]}
      hideIntermediateSteps={hideIntermediateSteps}
      hasEarlierMessages={onLoadEarlier !== undefined}
      onLoadEarlier={onLoadEarlier}
    >
      <HistoryMessageList
        messages={messages}
        turnGroups={turnGroups}
        prefixSummary={null}
        supersededTaskCards={NO_SUPERSEDED}
        hideIntermediateSteps={hideIntermediateSteps}
        isStreaming={isStreaming}
        isBranchViewerMode={false}
        isOnOldBranch={false}
        isCliMode={false}
        isCodexSession={false}
        isBranchNavigationDisabled={false}
        isRewinding={false}
        isSummarizing={false}
        summarizingMessageUuid={null}
        isEditing={false}
        onNavigateBranch={noop}
        onEditSubmit={noop}
        onRewind={noop}
        onSummarize={noop}
        onFork={noop}
      />
    </MessageArea>
  );
}

const rendersOf = (ids: string[]) => ids.map((id) => bubbleRenders.get(id) ?? 0);

const ROW_PX = 100;

/**
 * Layout stand-in for jsdom (no layout engine): every list item is 100px tall, the
 * scroll container is 768px tall over a 20,000px content, and `scrollTo` moves
 * scrollTop and fires the scroll event the virtualizer listens to.
 */
function installLayout() {
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const h = this.hasAttribute('data-index') ? ROW_PX : 0;
    return { top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  // Clamped like a browser: the virtualizer opens a chat at its bottom by asking for
  // an offset past the end.
  const scrollTo = vi.fn(function (this: HTMLElement, opts: ScrollToOptions) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    this.scrollTop = Math.min(opts.top ?? this.scrollTop, max);
    this.dispatchEvent(new Event('scroll'));
  });
  (HTMLElement.prototype as unknown as { scrollTo: unknown }).scrollTo = scrollTo;
  return {
    sizeContainer() {
      const container = document.querySelector('[data-testid="message-area"] .overflow-y-auto') as HTMLElement;
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 20000 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 768 });
    },
    restore() {
      rectSpy.mockRestore();
      delete (HTMLElement.prototype as unknown as { scrollTo?: unknown }).scrollTo;
    },
  };
}

const SCROLLER_PADDING_PX = 32;

/**
 * Browser-like layout for jsdom: the scroll container is `areaPx` tall, its content is
 * the list's height plus the container padding, scrollTop is clamped to what that content
 * allows, and a scroll event fires only when the position actually moves — so a container
 * the conversation fits in never fires one (installLayout above fires on every scrollTo).
 * `asyncScrollEvents`: the event fires a frame after the write, as in a browser.
 */
function installBrowserLayout(areaPx: number, rowPx: number, { asyncScrollEvents = false } = {}) {
  const isScroller = (el: Element) =>
    el.classList.contains('overscroll-contain') && el.parentElement?.getAttribute('data-testid') === 'message-area';
  const contentPx = (el: Element) => {
    const sizer = el.querySelector<HTMLElement>('div[style*="position: relative"]');
    return (sizer ? parseFloat(sizer.style.height) || 0 : 0) + SCROLLER_PADDING_PX;
  };
  const maxTop = (el: Element) => Math.max(0, contentPx(el) - areaPx);
  const tops = new WeakMap<Element, number>();
  const spies = [
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-index')) return rowPx;
      return isScroller(this) ? areaPx : 0;
    }),
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return isScroller(this) ? areaPx : 0;
    }),
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return isScroller(this) ? Math.max(areaPx, contentPx(this)) : 0;
    }),
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      const top = tops.get(this) ?? 0;
      return isScroller(this) ? Math.min(top, maxTop(this)) : top;
    }),
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, value: number) {
      if (!isScroller(this)) { tops.set(this, value); return; }
      const before = this.scrollTop;
      tops.set(this, Math.max(0, Math.min(value, maxTop(this))));
      if (this.scrollTop === before) return;
      if (asyncScrollEvents) requestAnimationFrame(() => this.dispatchEvent(new Event('scroll')));
      else this.dispatchEvent(new Event('scroll'));
    }),
    // The list root sits below the container's top padding and moves up as it scrolls, so
    // the list's offset inside the content stays the padding (jsdom puts every box at 0,
    // which made that offset follow the scroll position).
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroller = this.parentElement?.closest('.overscroll-contain');
      const isListRoot = this.firstElementChild?.matches('div[style*="position: relative"]') && scroller && isScroller(scroller);
      const top = isListRoot ? SCROLLER_PADDING_PX / 2 - scroller.scrollTop : 0;
      return { top, left: 0, right: 0, bottom: top, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }),
  ];
  (HTMLElement.prototype as unknown as { scrollTo: unknown }).scrollTo = function (this: HTMLElement, opts: ScrollToOptions) {
    if (opts.top !== undefined) this.scrollTop = opts.top;
  };
  return {
    scroller: () => document.querySelector('[data-testid="message-area"] > .overscroll-contain') as HTMLElement,
    restore() {
      spies.forEach((s) => s.mockRestore());
      delete (HTMLElement.prototype as unknown as { scrollTo?: unknown }).scrollTo;
    },
  };
}

describe('HistoryMessageList', () => {
  beforeEach(() => {
    bubbleRenders.clear();
    useChatStore.setState({ isStreaming: false, streamingSegments: [], streamingSessionId: null, streamingMessageId: null });
    useMessageStore.setState({ messages: [], currentSessionId: 'session-1' });
  });

  describe('render isolation (Task 2.8)', () => {
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); });

    it('(a) streaming chunks do not re-render any history row', async () => {
      const messages = conversation(4);
      useMessageStore.setState({ messages });
      render(<Harness />);
      const ids = messages.map((m) => m.id);
      expect(rendersOf(ids).every((n) => n >= 1)).toBe(true);

      // Turn start flips isStreaming on every row once — that is not a per-chunk cost.
      act(() => { useChatStore.getState().startStreaming('session-1', 'msg-1'); });
      const atTurnStart = rendersOf(ids);

      for (const piece of ['Hel', 'lo, ', 'wor', 'ld']) {
        act(() => { useChatStore.getState().appendStreamingContent(piece); });
      }

      expect(screen.getByText('Hello, world')).toBeInTheDocument();
      expect(rendersOf(ids)).toEqual(atTurnStart);
    });

    it('(b) a turn-end diff that changes one message re-renders only that row', () => {
      const messages = conversation(4);
      useMessageStore.setState({ messages });
      render(<Harness />);
      const ids = messages.map((m) => m.id);
      const before = rendersOf(ids);

      // 57.2 diff result: unchanged messages keep their object identity.
      const next = messages.map((m, i) => (i === 3 ? { ...m, content: 'answer 4 (edited)' } : m));
      act(() => { useMessageStore.setState({ messages: next }); });

      const after = rendersOf(ids);
      expect(after.map((n, i) => n - before[i])).toEqual([0, 0, 0, 1, 0, 0, 0, 0]);
      expect(screen.getByText('answer 4 (edited)')).toBeInTheDocument();
    });

    it('(c) prepending an earlier page leaves the existing rows alone', () => {
      const window = conversation(3, 101);
      useMessageStore.setState({ messages: window });
      render(<Harness />);
      layout.sizeContainer();
      // Where an opened chat is (sized only after the mount here): at its end, the list told.
      const container = document.querySelector('[data-testid="message-area"] .overflow-y-auto') as HTMLElement;
      act(() => { container.scrollTo({ top: Number.MAX_SAFE_INTEGER }); });
      const ids = window.map((m) => m.id);
      const before = rendersOf(ids);

      const earlier = conversation(3, 1);
      act(() => { useMessageStore.setState({ messages: [...earlier, ...window] }); });

      expect(rendersOf(ids)).toEqual(before);
      expect(rendersOf(earlier.map((m) => m.id)).every((n) => n === 1)).toBe(true);
    });
  });

  describe('virtualized jump (Task 5.4 / 5.6)', () => {
    // Only the groups around the viewport (its height + overscan) are mounted.
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); });

    it('reaches a loaded but unmounted tool card through the index jump and resolves the mounted element', async () => {
      const messages = conversation(40);
      // A tool card deep in the list (group index 60 of 81).
      messages.splice(60, 0, toolMsg(500, 'deep'));
      useMessageStore.setState({ messages });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      layout.sizeContainer();

      expect(document.getElementById('tool-deep')).toBeNull();
      expect(document.querySelectorAll('[data-index]').length).toBeLessThan(30);

      let resolved: HTMLElement | null = null;
      await act(async () => {
        resolved = await areaRef.current!.scrollToElement('tool-deep', { block: 'center' });
      });

      expect(resolved).not.toBeNull();
      expect(resolved!.id).toBe('tool-deep');
      expect(document.getElementById('tool-deep')).toBe(resolved);
    });

    it('anchors and reaches a tool card that is the first piece of its record by its tool block id', async () => {
      // Claude Code writes one block per record: such a card's id is the bare record
      // uuid, and only the parser's toolUseId names the block a notification points at.
      const messages = conversation(40);
      messages.splice(60, 0, { ...toolMsg(500, 'x'), id: uuid(500), toolUseId: 'toolu_first' });
      useMessageStore.setState({ messages });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      layout.sizeContainer();

      expect(document.getElementById('tool-toolu_first')).toBeNull();
      let resolved: HTMLElement | null = null;
      await act(async () => {
        resolved = await areaRef.current!.scrollToElement('tool-toolu_first', { block: 'center' });
      });

      expect(resolved).not.toBeNull();
      expect(resolved!.id).toBe('tool-toolu_first');
      expect(document.getElementById(`tool-${uuid(500)}`)).toBeNull();
    });

    it('reaches an unmounted row by message id (branch navigation target)', async () => {
      const messages = conversation(40);
      useMessageStore.setState({ messages });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      layout.sizeContainer();
      const target = messages[70].id;
      expect(document.querySelector(`[data-message-id="${target}"]`)).toBeNull();

      let resolved: HTMLElement | null = null;
      await act(async () => {
        resolved = await areaRef.current!.scrollToElement(target, { block: 'nearest' });
      });

      expect(resolved).not.toBeNull();
      expect(resolved!.dataset.messageId).toBe(target);
    });

    it('resolves null for a target that is not in the loaded list (57.3: ask for the earlier page)', async () => {
      useMessageStore.setState({ messages: conversation(5) });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);

      let resolved: HTMLElement | null | undefined;
      await act(async () => {
        resolved = await areaRef.current!.scrollToElement('tool-not-loaded');
      });
      expect(resolved).toBeNull();
    });

    it('keeps the DOM bounded however much history is loaded', () => {
      useMessageStore.setState({ messages: conversation(300) });
      render(<Harness />);
      expect(document.querySelectorAll('[data-message-id]').length).toBeLessThan(40);
    });
  });

  // RU-03.2.1 #17: the list mounts with the container (a reopened conversation), the
  // virtualizer opens it at its bottom by asking for an offset past the end.
  describe('opening a conversation — RU-03.2.1 v2 #17', () => {
    let layout: ReturnType<typeof installBrowserLayout>;
    afterEach(() => { layout.restore(); });
    const mountedGroups = () => document.querySelectorAll('[data-index]').length;

    it('mounts every group of a conversation that fits a tall chat area, and keeps doing so as it grows', () => {
      layout = installBrowserLayout(1841, 72);
      useMessageStore.setState({ messages: conversation(4) });
      render(<Harness />);
      expect(mountedGroups()).toBe(8);

      act(() => { useMessageStore.setState({ messages: conversation(5) }); });
      expect(mountedGroups()).toBe(10);
    });

    it('reaches the first message of such a conversation', async () => {
      layout = installBrowserLayout(1841, 72);
      const messages = conversation(4);
      useMessageStore.setState({ messages });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);

      let resolved: HTMLElement | null = null;
      await act(async () => {
        resolved = await areaRef.current!.scrollToElement(messages[0].id, { block: 'nearest' });
      });
      expect(resolved).not.toBeNull();
      expect(resolved!.dataset.messageId).toBe(messages[0].id);
    });

    it('still opens a conversation taller than the chat area at its bottom, without asking for the earlier page', () => {
      layout = installBrowserLayout(577, 72);
      const onLoadEarlier = vi.fn();
      useMessageStore.setState({ messages: conversation(6) });
      render(<Harness onLoadEarlier={onLoadEarlier} />);

      const scroller = layout.scroller();
      expect(scroller.scrollHeight - scroller.clientHeight).toBeGreaterThan(120);
      expect(scroller.scrollTop).toBe(scroller.scrollHeight - scroller.clientHeight);
      expect(onLoadEarlier).not.toHaveBeenCalled();
    });

    // A just-opened conversation stuck hundreds of px above its end: rows above the view
    // re-measured in the frame the bottom was written, and the list corrected the position
    // from its own copy — still the old position, the browser's scroll event being a frame
    // away — which undid the bottom write.
    it('a row above the view re-measured right after a bottom write keeps the bottom', async () => {
      layout = installBrowserLayout(577, 72, { asyncScrollEvents: true });
      useMessageStore.setState({ messages: conversation(20) });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      await frame();
      const scroller = layout.scroller();
      const v = lastVirtualizer.current as Virtualizer<HTMLDivElement, Element>;

      const end = () => scroller.scrollHeight - scroller.clientHeight;
      expect(scroller.scrollTop).toBe(end());
      expect(v.scrollOffset).toBe(end());

      // Pinned at the end, the last row takes its real height: the end moves down 300px.
      act(() => { v.resizeItem(v.measurementsCache.length - 1, v.measurementsCache[v.measurementsCache.length - 1].size + 300); });
      expect(end() - scroller.scrollTop).toBe(300);

      // A bottom-keeping correction writes the end, and in the same frame the first row
      // (unmounted, above the view) is measured for the first time — shorter than its estimate.
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        v.resizeItem(0, v.measurementsCache[0].size - 100);
      });
      await frame();
      expect(scroller.scrollTop).toBe(end());
    });
  });

  // RU-03.2.3 v2 verify22 #24 — a row above the view re-measured: the list keeps the rows
  // below still by writing the scroll position at once. That write stops a smooth scroll the
  // app started, so while a smooth jump runs the list leaves the position to the jump (which
  // re-aims — MessageArea.hideIntermediateSteps.test.tsx #24).
  describe('size corrections during a smooth jump — RU-03.2.3 v2 verify22 #24', () => {
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); });

    type SizeRule = Virtualizer<HTMLDivElement, Element>['shouldAdjustScrollPositionOnItemSizeChange'];
    const sizeRule = (): SizeRule => (lastVirtualizer.current as Virtualizer<HTMLDivElement, Element>).shouldAdjustScrollPositionOnItemSizeChange;

    it('stands aside while a smooth jump runs, and is the library rule again once it ends', async () => {
      const messages = conversation(20);
      useMessageStore.setState({ messages });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      layout.sizeContainer();
      const scroller = document.querySelector('[data-testid="message-area"] .overflow-y-auto') as HTMLElement;
      // No jump: the library's own rule (undefined) corrects for rows above the view.
      expect(sizeRule()).toBeUndefined();

      // A smooth jump on its way (the browser animates it: no position yet).
      const smooth: number[] = [];
      const instant = HTMLElement.prototype.scrollTo;
      HTMLElement.prototype.scrollTo = function (this: HTMLElement, opts?: ScrollToOptions | number) {
        if (typeof opts === 'object' && opts.behavior === 'smooth') { smooth.push(opts.top!); return; }
        (instant as (o?: ScrollToOptions) => void).call(this, opts as ScrollToOptions);
      } as typeof HTMLElement.prototype.scrollTo;
      const mounted = document.querySelectorAll<HTMLElement>('[data-message-id]');
      await act(async () => {
        await areaRef.current!.scrollToElement(mounted[0].dataset.messageId!, { block: 'start', smooth: true });
      });
      expect(smooth.length).toBeGreaterThan(0);
      const v = lastVirtualizer.current as Virtualizer<HTMLDivElement, Element>;
      const above = v.measurementsCache[0];
      expect(sizeRule()?.(above, 50, v)).toBe(false);

      // The jump ends (its scroll ends short of the target until it gives up).
      act(() => { for (let k = 0; k < 3; k++) scroller.dispatchEvent(new Event('scrollend')); });
      expect(sizeRule()).toBeUndefined();

      // An instant jump is at its target at once and the library's correction keeps it there.
      await act(async () => {
        await areaRef.current!.scrollToElement(mounted[0].dataset.messageId!, { block: 'start' });
      });
      expect(sizeRule()).toBeUndefined();
    });

    it('a reader scroll that takes over the jump gives the corrections back', async () => {
      useMessageStore.setState({ messages: conversation(20) });
      const areaRef = createRef<MessageAreaHandle>();
      render(<Harness areaRef={areaRef} />);
      layout.sizeContainer();
      const scroller = document.querySelector('[data-testid="message-area"] .overflow-y-auto') as HTMLElement;
      scroller.scrollTop = 3000; // room to scroll up
      const instant = HTMLElement.prototype.scrollTo;
      HTMLElement.prototype.scrollTo = function (this: HTMLElement, opts?: ScrollToOptions | number) {
        if (typeof opts === 'object' && opts.behavior === 'smooth') return;
        (instant as (o?: ScrollToOptions) => void).call(this, opts as ScrollToOptions);
      } as typeof HTMLElement.prototype.scrollTo;
      const mounted = document.querySelectorAll<HTMLElement>('[data-message-id]');
      await act(async () => {
        await areaRef.current!.scrollToElement(mounted[0].dataset.messageId!, { block: 'start', smooth: true });
      });
      expect(sizeRule()).toBeDefined();

      // A wheel notch, then its scroll: the reader's — the jump gives way.
      fireEvent.wheel(scroller, { deltaY: -120 });
      act(() => { scroller.scrollTop -= 100; scroller.dispatchEvent(new Event('scroll')); });
      expect(sizeRule()).toBeUndefined();
    });
  });

  describe('Codex question cards — one card, at the answer', () => {
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); });

    it('renders an answered card once, where its answer entered — not where Codex asked', () => {
      const ts = '2026-10-03T00:00:00.000Z';
      const messages: HistoryMessage[] = [
        { id: uuid(1), type: 'user', content: 'grovespec next', timestamp: ts },
        {
          id: 'call_Q', type: 'tool_use', content: '', timestamp: ts, parentId: uuid(1),
          toolName: 'request_user_input_async',
          toolInput: { questions: [{ title: 'Adopt the proposal?', options: ['Adopt (recommended)', 'Revise'] }] },
        },
        { id: 'm-wait', type: 'assistant', content: 'Waiting for your pick.', timestamp: ts, parentId: 'call_Q' },
        { id: uuid(3), type: 'user', content: 'Adopt the proposal? → Adopt (recommended)', timestamp: ts, parentId: 'm-wait' },
        { id: uuid(4), type: 'assistant', content: 'Adopted.', timestamp: ts, parentId: uuid(3) },
      ];
      useMessageStore.setState({ messages });
      render(<Harness />);

      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(1);
      expect(cards[0].closest('[data-message-id]')?.getAttribute('data-message-id')).toBe(uuid(3));
      expect(cards[0]).toHaveTextContent('Adopt (recommended)');
      expect(document.querySelector('[data-message-id="call_Q"]')).toBeNull();
      expect(screen.queryByTestId(`bubble-${uuid(3)}`)).not.toBeInTheDocument();
      const wait = screen.getByTestId('bubble-m-wait');
      expect(wait.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId(`bubble-${uuid(1)}`)).toHaveTextContent('grovespec next');
    });

    it('renders the card at its answer when the question sits before the loaded window (57.3 prefix)', () => {
      const ts = '2026-10-03T00:00:00.000Z';
      const earlierQuestion: HistoryMessage = {
        id: 'call_Early', type: 'tool_use', content: '', timestamp: ts,
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: 'Adopt the proposal?', options: ['Adopt'] }] },
      };
      const messages: HistoryMessage[] = [
        { id: uuid(1), type: 'user', content: 'Adopt the proposal? → Adopt', timestamp: ts },
        { id: uuid(2), type: 'assistant', content: 'Adopted.', timestamp: ts, parentId: uuid(1) },
      ];
      useMessageStore.setState({ messages });
      render(
        <MessageArea isStreaming={false} scrollDependencies={[messages]}>
          <HistoryMessageList
            messages={messages}
            turnGroups={computeTurnGroups(messages)}
            prefixSummary={{ agentCommands: [], hasBranches: false, onOldBranch: false, hasCompactBoundary: false, taskChecklist: [], taskNotificationToolUseIds: [], openCodexQuestions: [earlierQuestion] }}
            supersededTaskCards={NO_SUPERSEDED}
            hideIntermediateSteps={false}
            isStreaming={false}
            isBranchViewerMode={false}
            isOnOldBranch={false}
            isCliMode={false}
            isCodexSession={true}
            isBranchNavigationDisabled={false}
            isRewinding={false}
            isSummarizing={false}
            summarizingMessageUuid={null}
            isEditing={false}
            onNavigateBranch={noop}
            onEditSubmit={noop}
            onRewind={noop}
            onSummarize={noop}
            onFork={noop}
          />
        </MessageArea>
      );

      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(1);
      expect(cards[0].closest('[data-message-id]')?.getAttribute('data-message-id')).toBe(uuid(1));
      expect(cards[0]).toHaveTextContent('Adopt');
      expect(screen.queryByTestId(`bubble-${uuid(1)}`)).not.toBeInTheDocument();
    });
  });

  describe('hidden intermediate steps (header toggle)', () => {
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); });
    // A thinking block's header (collapsed by default): its expand toggle.
    const thinkingBlocks = () => document.querySelectorAll('button[aria-expanded][aria-controls]');

    const ts = '2026-10-08T00:00:00.000Z';
    // One assistant record split by the parser: thinking → tool → text (one turn group),
    // then a record that is only a tool call (a group of its own), a task notice and the plan.
    const messages: HistoryMessage[] = [
      { id: uuid(1), type: 'user', content: 'fix the bug', timestamp: ts },
      { id: uuid(2), type: 'assistant', content: '', thinking: 'where is it?', timestamp: ts, parentId: uuid(1) },
      { id: `${uuid(2)}-tool-read`, type: 'tool_use', content: '', toolName: 'Read', toolInput: {}, timestamp: ts, parentId: uuid(2) },
      { id: `${uuid(2)}-text-1`, type: 'assistant', content: 'Found it.', thinking: 'that line', timestamp: ts, parentId: `${uuid(2)}-tool-read` },
      { ...toolMsg(4, 'edit'), id: uuid(4), parentId: `${uuid(2)}-text-1` },
      { id: uuid(5), type: 'task_notification', content: '', taskStatus: 'completed', taskSummary: 'tests passed', timestamp: ts, parentId: uuid(4) },
      { id: uuid(6), type: 'tool_use', content: '', toolName: 'ExitPlanMode', toolInput: { plan: 'the plan' }, timestamp: ts, parentId: uuid(5) },
      { id: uuid(7), type: 'assistant', content: 'Fixed.', timestamp: ts, parentId: uuid(6) },
    ];

    it('shows every step by default', () => {
      useMessageStore.setState({ messages });
      render(<Harness />);

      expect(document.querySelectorAll('[data-tool-card]')).toHaveLength(3);
      expect(thinkingBlocks()).toHaveLength(2);
      expect(screen.getByText(/tests passed/)).toBeInTheDocument();
    });

    it('leaves tool calls, thinking and task notices out — wrappers and emptied groups too', () => {
      useMessageStore.setState({ messages });
      render(<Harness hideIntermediateSteps />);

      // The conversation stays: request, the text of the split record, the plan, the answer.
      expect(screen.getByTestId(`bubble-${uuid(1)}`)).toHaveTextContent('fix the bug');
      expect(screen.getByTestId(`bubble-${uuid(2)}-text-1`)).toHaveTextContent('Found it.');
      expect(screen.getByTestId(`bubble-${uuid(7)}`)).toHaveTextContent('Fixed.');
      expect(document.querySelector(`[data-message-id="${uuid(6)}"] [data-tool-card]`)).not.toBeNull();

      // Only the plan card is left; no thinking, no task notice, no empty wrapper.
      expect(document.querySelectorAll('[data-tool-card]')).toHaveLength(1);
      expect(thinkingBlocks()).toHaveLength(0);
      expect(screen.queryByText(/tests passed/)).not.toBeInTheDocument();
      for (const id of [uuid(2), `${uuid(2)}-tool-read`, uuid(4), uuid(5)]) {
        expect(document.querySelector(`[data-message-id="${id}"]`)).toBeNull();
      }
      // The tool-only record and the notice were whole groups: they are not list items.
      expect(document.querySelector(`[data-turn-group="${uuid(4)}"]`)).toBeNull();
      expect(document.querySelector(`[data-turn-group="${uuid(5)}"]`)).toBeNull();
    });
  });

  describe('stop cards — RU-03.1 v2 #31', () => {
    let layout: ReturnType<typeof installLayout>;
    beforeEach(() => { layout = installLayout(); });
    afterEach(() => { layout.restore(); useChatStore.setState({ lastResultError: null }); });
    const ts = '2026-12-01T00:00:00.000Z';
    const recordedStop = (id: string, parentId: string): HistoryMessage => ({
      id, type: 'system', subtype: 'abort', content: 'Response was interrupted.', timestamp: ts, parentId, abortFromTranscript: true,
    });
    // Two turns, each stopped: the earlier one's card and the latest one's.
    const messages: HistoryMessage[] = [
      userMsg(1), assistantMsg(2), recordedStop('stop-a', uuid(2)),
      { ...userMsg(3), parentId: 'stop-a' }, assistantMsg(4), recordedStop('stop-b', uuid(4)),
    ];

    it('with no turn error, both recorded stop cards show', () => {
      useMessageStore.setState({ messages });
      render(<Harness />);
      expect(screen.getAllByTestId('abort-card')).toHaveLength(2);
    });

    it('while the latest turn\'s error card is up, that turn\'s recorded stop card stays out — the earlier one stays', () => {
      useChatStore.setState({ lastResultError: { subtype: 'error_during_execution', result: 'timed out' } });
      useMessageStore.setState({ messages });
      render(<Harness />);
      expect(screen.getAllByTestId('abort-card')).toHaveLength(1);
      expect(document.querySelector('[data-message-id="stop-a"]')).not.toBeNull();
      expect(document.querySelector('[data-message-id="stop-b"]')).toBeNull();
    });

    it('the stopping tab\'s own card (not from the record) is never hidden by an error', () => {
      useChatStore.setState({ lastResultError: { subtype: 'error', result: 'x' } });
      useMessageStore.setState({ messages: [userMsg(1), assistantMsg(2), { ...recordedStop('live', uuid(2)), abortFromTranscript: undefined }] });
      render(<Harness />);
      expect(screen.getAllByTestId('abort-card')).toHaveLength(1);
    });
  });
});

describe('HistoryMessageRow — stop card wording (RU-03.1 v2 #31)', () => {
  const card = (extra: Partial<HistoryMessage>): HistoryMessage => ({
    id: 'stop', type: 'system', subtype: 'abort', content: 'stored body', timestamp: '2026-12-01T00:00:00.000Z', ...extra,
  });
  const row = (message: HistoryMessage) => render(<HistoryMessageRow message={message} hideCompactEcho={false} cardPick={null} />);

  it('a card restored from the record reads the neutral "interrupted" wording in the viewer\'s language', () => {
    row(card({ abortFromTranscript: true }));
    expect(screen.getByTestId('abort-card')).toHaveTextContent(i18n.t('notification:streaming.interrupted'));
    expect(screen.getByTestId('abort-card')).not.toHaveTextContent('stored body');
  });

  it('the stopping tab\'s own card reads "canceled by user"', () => {
    row(card({}));
    expect(screen.getByTestId('abort-card')).toHaveTextContent(i18n.t('notification:streaming.aborted'));
  });
});

describe('HistoryMessageRow — AskUserQuestion card', () => {
  const ask = (toolResult?: HistoryMessage['toolResult']): HistoryMessage => ({
    id: 'ask-1',
    type: 'tool_use',
    content: 'Calling AskUserQuestion',
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Commit now?', header: 'Commit', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false }] },
    timestamp: '2026-10-09T00:00:00.000Z',
    ...(toolResult ? { toolResult } : {}),
  });
  const row = (message: HistoryMessage) => render(<HistoryMessageRow message={message} hideCompactEcho={false} cardPick={null} />);

  it('shows the answer a successful result carries', () => {
    row(ask({ success: true, output: 'Yes' }));
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(screen.queryByText('응답 없음')).toBeNull();
  });

  it('shows the recorded answer, not the sentence handed to the model', () => {
    row(ask({
      success: true,
      output: 'Your questions have been answered: "Commit now?"="Yes". You can now continue with these answers in mind.',
      answers: { 'Commit now?': 'Yes' },
    }));
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(screen.queryByText(/Your questions have been answered/)).toBeNull();
  });

  // The engine closed — or the turn was stopped — while the question waited: the
  // transcript records a rejection, not a reply (production 2026-10-09).
  it('says a rejected question went unanswered instead of claiming a reply', () => {
    row(ask({ success: false, error: "The user doesn't want to proceed with this tool use." }));
    expect(screen.getByText('응답 없음')).toBeInTheDocument();
  });

  it('says a question without any result went unanswered', () => {
    row(ask());
    expect(screen.getByText('응답 없음')).toBeInTheDocument();
  });

  // RU-03.2.3 v2 #22: a recorded question nobody answered still says what it asked.
  it('#22 a recorded question nobody answered keeps its text and shows its options dimmed', () => {
    row(ask({ success: false, error: "The user doesn't want to proceed with this tool use." }));
    expect(screen.getByTestId('question-text')).toHaveTextContent('Commit now?');
    expect(screen.getByRole('button', { name: 'Yes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'No' })).toBeDisabled();
  });

  it('#22 a recorded answered question keeps its text above the answer', () => {
    row(ask({ success: true, output: 'Yes' }));
    expect(screen.getByTestId('question-text')).toHaveTextContent('Commit now?');
    expect(screen.getByTestId('question-answer')).toHaveTextContent('Yes');
  });
});

describe('HistoryMessageRow — engine notice', () => {
  const notice = (n: HistoryMessage['notice']): HistoryMessage => ({
    id: 'n-1', type: 'system', subtype: 'engine-notice', content: '', timestamp: '2026-10-11T00:00:00.000Z', notice: n,
  });
  const row = (message: HistoryMessage) => render(<HistoryMessageRow message={message} hideCompactEcho={false} cardPick={null} />);

  it('shows a short line and keeps the engine wording in a details box', () => {
    row(notice({ kind: 'model_fallback', fromModel: 'claude-fable-5', toModel: 'claude-opus-4-8', message: 'Switched to Opus 4.8.' }));
    expect(screen.getByTestId('engine-notice')).toHaveTextContent('→');
    expect(screen.queryByTestId('engine-notice-details')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('engine-notice-details')).toHaveTextContent('Switched to Opus 4.8.');
  });

  it('lists each retry error in the details', () => {
    row(notice({ kind: 'api_retry', attempt: 2, maxRetries: 10, errors: ['Connection dropped', 'overloaded (529)'] }));
    expect(screen.getByTestId('engine-notice')).toHaveTextContent('2/10');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('engine-notice-details').textContent).toBe('1. Connection dropped\n2. overloaded (529)');
  });
});

describe('HistoryMessageRow — RU-03.2.1 v2', () => {
  const ts = '2026-10-26T00:00:00.000Z';
  // A thinking block's header (collapsed by default): its expand toggle.
  const thinkingBlocks = () => document.querySelectorAll('button[aria-expanded][aria-controls]');

  it('#9 an answer recorded with its thinking keeps the bubble actions — the fork point too', () => {
    const answer: HistoryMessage = { id: 'a-1', type: 'assistant', content: 'Done.', thinking: 'how?', timestamp: ts };
    render(<HistoryMessageRow message={answer} hideCompactEcho={false} cardPick={null} hideThinking={false} onFork={noop} />);
    expect(thinkingBlocks()).toHaveLength(1);
    expect(screen.getByTestId('bubble-a-1')).toHaveAttribute('data-forkable');
  });

  it('#10 a thinking block kept on a tool call shows with the call; hidden steps leave it out', () => {
    const call: HistoryMessage = { id: 'a-2-tool-x', type: 'tool_use', content: '', toolName: 'Read', toolInput: {}, thinking: 'read the file first', timestamp: ts };
    const { unmount } = render(<HistoryMessageRow message={call} hideCompactEcho={false} cardPick={null} hideThinking={false} />);
    expect(thinkingBlocks()).toHaveLength(1);
    expect(document.querySelectorAll('[data-tool-card]')).toHaveLength(1);
    unmount();

    render(<HistoryMessageRow message={call} hideCompactEcho={false} cardPick={null} hideThinking />);
    expect(thinkingBlocks()).toHaveLength(0);
    expect(document.querySelectorAll('[data-tool-card]')).toHaveLength(1);
  });

  it.each([
    ['a question without options', { questions: [{ question: 'Continue?', header: 'Q' }] }],
    ['questions that are not a list', { questions: 'Continue?' }],
  ])('#14 %s renders a card instead of taking the screen down', (_label, toolInput) => {
    const ask: HistoryMessage = { id: 'ask-x', type: 'tool_use', content: '', toolName: 'AskUserQuestion', toolInput, timestamp: ts };
    render(<HistoryMessageRow message={ask} hideCompactEcho={false} cardPick={null} hideThinking={false} />);
    expect(screen.getByTestId('interactive-response-card')).toBeInTheDocument();
  });
});

describe('HistoryMessageRow — RU-03.2.3 v2', () => {
  // #6: the tool card can only tell a still-running call from one whose result was
  // never written if the row hands it whether this conversation has a turn running.
  it('#6 tells the tool card whether the conversation has a turn in progress', () => {
    const call: HistoryMessage = { id: 'a-3-tool-y', type: 'tool_use', content: '', toolName: 'Bash', toolInput: {}, timestamp: '2026-10-28T00:00:00.000Z' };
    const { unmount } = render(<HistoryMessageRow message={call} hideCompactEcho={false} cardPick={null} hideThinking={false} isStreaming />);
    expect(document.querySelector('[data-tool-card]')).toHaveAttribute('data-turn-in-progress');
    unmount();

    render(<HistoryMessageRow message={call} hideCompactEcho={false} cardPick={null} hideThinking={false} isStreaming={false} />);
    expect(document.querySelector('[data-tool-card]')).not.toHaveAttribute('data-turn-in-progress');
  });
});
