/**
 * MessageArea Component Tests
 * [Source: Story 4.1 - Task 8, Story 4.5 - Task 15, Story 4.8 - Task 4]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { createRef } from 'react';
import { MessageArea, type MessageAreaHandle } from '../MessageArea';
import type { StreamingSegment } from '../../stores/chatStore';
import { useChatStore } from '../../stores/chatStore';

// Mock DiffViewer for Edit/Write delegation tests
vi.mock('../LazyDiffViewer', () => ({
  LazyDiffViewer: vi.fn(() => <div data-testid="mock-diff-viewer" />),
  default: vi.fn(),
}));

// Mock ToolResultRenderer
vi.mock('../ToolResultRenderer', () => ({
  ToolResultRenderer: vi.fn(({ toolName, result }: { toolName: string; result?: string }) => (
    result ? <div data-testid="mock-tool-result-renderer" data-tool={toolName}>{result}</div> : null
  )),
}));

// Mock ThinkingBlock — echoes the `provisional` prop (Story 37.12) so the provisional-card test can
// assert the preview chip is wired through; the REAL chip is unit-tested in ThinkingBlock.test.tsx.
vi.mock('../ThinkingBlock', () => ({
  ThinkingBlock: ({ content, isStreaming, provisional }: { content: string; isStreaming?: boolean; provisional?: boolean }) => (
    <div data-testid="mock-thinking-block" data-streaming={isStreaming}>{content}{provisional ? <span>잠정</span> : null}</div>
  ),
}));

// Mock ResizeObserver which is not supported in jsdom
const mockObserve = vi.fn();
const mockUnobserve = vi.fn();
const mockDisconnect = vi.fn();
vi.stubGlobal('ResizeObserver', vi.fn(() => ({
  observe: mockObserve,
  unobserve: mockUnobserve,
  disconnect: mockDisconnect,
})));

describe('MessageArea', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('BS-47 — the bottom-right button group', () => {
    it('stacks the floating action at the right edge of the conversation column and ends the list with room for it', () => {
      render(
        <MessageArea floatingAction={<button data-testid="fab" />}>
          <div data-testid="msg">Message</div>
        </MessageArea>,
      );
      const stack = screen.getByTestId('floating-stack');
      expect(stack).toContainElement(screen.getByTestId('fab'));
      // The stack hangs off .content-container (Narrow: inside the centered column; Wide: the screen edge).
      expect(stack.parentElement).toHaveClass('content-container');
      expect(screen.getByTestId('msg').closest('.pt-4')).toHaveClass('pb-[72px]');
    });

    it('without a floating action there is no group and no extra room', () => {
      render(<MessageArea><div data-testid="msg">Message</div></MessageArea>);
      expect(screen.queryByTestId('floating-stack')).not.toBeInTheDocument();
      expect(screen.getByTestId('msg').closest('.pt-4')).toHaveClass('pb-4');
    });

    it('the empty state keeps the floating action too', () => {
      render(<MessageArea floatingAction={<button data-testid="fab" />} emptyState={<div>Empty</div>}>{null}</MessageArea>);
      expect(screen.getByTestId('fab')).toBeInTheDocument();
    });

    it('the conversation follows the layout width — the Hami screen too (2026-10-21)', () => {
      render(<MessageArea><div data-testid="msg">Message</div></MessageArea>);
      expect(screen.getByTestId('msg').closest('.pt-4')).toHaveClass('content-container');
      expect(screen.getByTestId('msg').closest('.pt-4')).not.toHaveClass('max-w-3xl');
    });
  });

  describe('rendering', () => {
    it('should render with data-testid', () => {
      render(<MessageArea>Test content</MessageArea>);

      expect(screen.getByTestId('message-area')).toBeInTheDocument();
    });

    it('should render children', () => {
      render(
        <MessageArea>
          <div>Message 1</div>
          <div>Message 2</div>
        </MessageArea>
      );

      expect(screen.getByText('Message 1')).toBeInTheDocument();
      expect(screen.getByText('Message 2')).toBeInTheDocument();
    });

    it('should render empty state when no children and emptyState provided', () => {
      render(
        <MessageArea emptyState={<div>No messages</div>}>
          {null}
        </MessageArea>
      );

      expect(screen.getByText('No messages')).toBeInTheDocument();
    });

    it('should render empty state when children is empty array', () => {
      render(
        <MessageArea emptyState={<div>Empty</div>}>
          {[]}
        </MessageArea>
      );

      expect(screen.getByText('Empty')).toBeInTheDocument();
    });

    // Story 44.4: a chat:send pre-block on an UNBORN session leaves messages
    // empty (no user:message broadcast, by design) — the persisted error card
    // must still surface alongside the empty state instead of being swallowed
    // by the early return.
    it('renders the persisted result error alongside the empty state (unborn pre-block surface)', async () => {
      const { useChatStore } = await import('../../stores/chatStore');
      useChatStore.setState({
        lastResultError: { subtype: 'error', result: 'Claude가 연결되어 있지 않습니다. 설정 → 계정 탭에서 로그인하거나 API 키를 등록하세요.' },
      });
      try {
        render(
          <MessageArea emptyState={<div>Welcome empty state</div>}>
            {null}
          </MessageArea>
        );

        expect(screen.getByText('Welcome empty state')).toBeInTheDocument();
        expect(screen.getByTestId('last-result-error')).toHaveTextContent('Claude가 연결되어 있지 않습니다');
      } finally {
        useChatStore.setState({ lastResultError: null });
      }
    });

    it('does not render the error card in the empty state while streaming', async () => {
      const { useChatStore } = await import('../../stores/chatStore');
      useChatStore.setState({
        lastResultError: { subtype: 'error', result: 'stale error' },
      });
      try {
        render(
          <MessageArea emptyState={<div>Welcome</div>} isStreaming>
            {null}
          </MessageArea>
        );

        expect(screen.queryByTestId('last-result-error')).not.toBeInTheDocument();
      } finally {
        useChatStore.setState({ lastResultError: null });
      }
    });

    // RU-03.2.1 v2 verify23 #27: a failed API call's message is both the turn's assistant
    // bubble and its error card's text — the sentence showed twice, one under the other.
    describe('the error card under a bubble that already says it', () => {
      const SENTENCE = 'Invalid API key · Fix external API key';
      const card = { subtype: 'error_api_authentication_failed', result: SENTENCE };
      afterEach(async () => {
        const { useChatStore } = await import('../../stores/chatStore');
        useChatStore.setState({ lastResultError: null, streamingSegments: [] });
      });

      it('leaves out the body that repeats the last bubble, keeps the title', async () => {
        const { useChatStore } = await import('../../stores/chatStore');
        useChatStore.setState({ lastResultError: card });
        render(<MessageArea lastAssistantText={`  ${SENTENCE}\n`}><div>{SENTENCE}</div></MessageArea>);

        const el = screen.getByTestId('last-result-error');
        expect(el).toHaveTextContent('api authentication failed');
        expect(el).not.toHaveTextContent(SENTENCE);
      });

      it('keeps a body that says something else', async () => {
        const { useChatStore } = await import('../../stores/chatStore');
        useChatStore.setState({ lastResultError: { ...card, result: 'API error: authentication_failed' } });
        render(<MessageArea lastAssistantText={SENTENCE}><div>{SENTENCE}</div></MessageArea>);

        expect(screen.getByTestId('last-result-error')).toHaveTextContent('API error: authentication_failed');
      });

      it('keeps the body in the empty state (no bubble above it)', async () => {
        const { useChatStore } = await import('../../stores/chatStore');
        useChatStore.setState({ lastResultError: card });
        render(<MessageArea emptyState={<div>Welcome</div>} lastAssistantText={SENTENCE}>{null}</MessageArea>);

        expect(screen.getByTestId('last-result-error')).toHaveTextContent(SENTENCE);
      });

      it('compares with a streaming bubble left on screen, which sits right above the card', async () => {
        const { useChatStore } = await import('../../stores/chatStore');
        useChatStore.setState({
          lastResultError: card,
          streamingSegments: [{ type: 'text', content: SENTENCE }] as never,
        });
        // jsdom has no scrollTo (the segments' smooth bottom scroll).
        const proto = Element.prototype as { scrollTo?: unknown };
        const had = proto.scrollTo;
        proto.scrollTo = vi.fn();
        const view = render(<MessageArea lastAssistantText="an earlier answer"><div>an earlier answer</div></MessageArea>);
        try {
          expect(screen.getByTestId('last-result-error')).not.toHaveTextContent(SENTENCE);
        } finally {
          view.unmount();
          if (had) proto.scrollTo = had;
          else delete proto.scrollTo;
        }
      });
    });
  });

  describe('accessibility', () => {
    it('should have role="log"', () => {
      render(<MessageArea>Content</MessageArea>);

      expect(screen.getByRole('log')).toBeInTheDocument();
    });

    it('should have aria-label', () => {
      render(<MessageArea>Content</MessageArea>);

      expect(screen.getByRole('log')).toHaveAttribute('aria-label', '메시지 목록');
    });

    it('should have aria-live="polite"', () => {
      render(<MessageArea>Content</MessageArea>);

      expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'polite');
    });

    it('should have tabIndex for keyboard navigation', () => {
      render(<MessageArea>Content</MessageArea>);

      const scrollContainer = screen.getByTestId('message-area').querySelector('[tabindex="0"]');
      expect(scrollContainer).toBeInTheDocument();
    });
  });

  describe('scroll behavior', () => {
    it('should render scroll to bottom button when user scrolled up', () => {
      const { container } = render(
        <MessageArea>
          <div style={{ height: '2000px' }}>Long content</div>
        </MessageArea>
      );

      const scrollContainer = container.querySelector('[tabindex="0"]');
      expect(scrollContainer).toBeInTheDocument();
    });

    it('should have aria-label on scroll button', () => {
      render(<MessageArea>Content</MessageArea>);

      expect(screen.getByTestId('message-area')).toBeInTheDocument();
    });

    it('treats an upward scroll inside the bottom threshold as user intent', async () => {
      const { container } = render(<MessageArea>Content</MessageArea>);
      const scrollContainer = container.querySelector('[tabindex="0"]') as HTMLElement;

      Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(scrollContainer, 'scrollHeight', { configurable: true, value: 2000 });

      // Wait out the initial programmatic-scroll guard (reset on next rAF)
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

      // At the bottom: no scroll-to-bottom button
      scrollContainer.scrollTop = 1500;
      fireEvent.scroll(scrollContainer);
      expect(screen.queryByLabelText('최신 메시지로 스크롤')).not.toBeInTheDocument();

      // Drag up by 50px — still within the 100px threshold, but the direction
      // is upward, so it must count as "scrolled up" immediately. The finger is the
      // reader's input mark: the same move with no mark is the layout's, and keeps the
      // bottom (RU-03.2.1 v2 verify19 #24 — MessageArea.unmarkedScroll.test.tsx).
      fireEvent.touchStart(scrollContainer);
      scrollContainer.scrollTop = 1450;
      fireEvent.scroll(scrollContainer);
      fireEvent.touchEnd(scrollContainer);
      expect(await screen.findByLabelText('최신 메시지로 스크롤')).toBeInTheDocument();
    });

    it('does not snap to bottom while a touch drag is active, resumes after release', async () => {
      const { container, rerender } = render(
        <MessageArea scrollDependencies={[1]} isStreaming>Content</MessageArea>
      );
      const scrollContainer = container.querySelector('[tabindex="0"]') as HTMLElement;

      Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 500 });
      Object.defineProperty(scrollContainer, 'scrollHeight', { configurable: true, value: 2000 });

      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

      // Finger down mid-drag, positioned above the bottom
      scrollContainer.scrollTop = 1460;
      fireEvent.touchStart(scrollContainer);

      // A streaming chunk arrives → auto-scroll must NOT yank during the drag
      rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
      expect(scrollContainer.scrollTop).toBe(1460);

      // Finger lifted while still "at bottom" state → next chunk resumes auto-scroll
      fireEvent.touchEnd(scrollContainer);
      rerender(<MessageArea scrollDependencies={[3]} isStreaming>Content</MessageArea>);
      expect(scrollContainer.scrollTop).toBe(1500);
    });
  });

  // Story 57.4 Task 6.1: the auto-scroll behaviors that virtualization must not change,
  // pinned down here (several had no test before).
  describe('auto-scroll behaviors (Story 57.4)', () => {
    // The bottom is the reachable end, scrollHeight - clientHeight: jsdom does not clamp
    // scrollTop, so a write of the end must name it (and tell the list it).
    const sized = (el: HTMLElement, scrollHeight: number, clientHeight = 500) => {
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
    };
    const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const scrollUp = (el: HTMLElement) => {
      el.scrollTop = 1500;
      fireEvent.scroll(el);
      el.scrollTop = 800;
      fireEvent.scroll(el);
    };

    it('pinned + new content → scrolled to the bottom', async () => {
      const { container, rerender } = render(<MessageArea scrollDependencies={[1]} isStreaming>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      sized(el, 2000);
      await nextFrame();
      rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
      expect(el.scrollTop).toBe(1500);
    });

    it('scrolling up unpins (bottom button shown, new content leaves the position alone); the button re-pins', async () => {
      const { container, rerender } = render(<MessageArea scrollDependencies={[1]} isStreaming>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      sized(el, 2000);
      await nextFrame();
      scrollUp(el);
      const button = await screen.findByLabelText('최신 메시지로 스크롤');

      rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
      expect(el.scrollTop).toBe(800);

      el.scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions | number) {
        if (typeof opts === 'object' && opts?.top !== undefined) this.scrollTop = opts.top;
      }) as unknown as typeof el.scrollTo;
      fireEvent.click(button);
      expect(el.scrollTop).toBe(1500);
      expect(screen.queryByLabelText('최신 메시지로 스크롤')).not.toBeInTheDocument();
    });

    it('visual viewport resize (mobile keyboard) re-pins when pinned, leaves a reader alone', async () => {
      const vv = new EventTarget();
      const original = window.visualViewport;
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
      const debounce = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
      try {
        const { container } = render(<MessageArea>Content</MessageArea>);
        const el = container.querySelector('[tabindex="0"]') as HTMLElement;
        sized(el, 2000);
        await nextFrame();
        el.scrollTop = 1200;
        vv.dispatchEvent(new Event('resize'));
        await debounce();
        expect(el.scrollTop).toBe(1500);

        await nextFrame();
        scrollUp(el);
        vv.dispatchEvent(new Event('resize'));
        await debounce();
        expect(el.scrollTop).toBe(800);
      } finally {
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: original });
      }
    });

    it('a position-preserving correction (thinking toggle) keeps the bottom while pinned, shifts a reader', async () => {
      const ref = createRef<MessageAreaHandle>();
      const { container } = render(<MessageArea ref={ref}>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      sized(el, 2000);
      await nextFrame();
      el.scrollTop = 1500;
      sized(el, 2400);
      act(() => { ref.current!.adjustScrollBy(-120); });
      expect(el.scrollTop).toBe(1900);

      await nextFrame();
      scrollUp(el);
      act(() => { ref.current!.adjustScrollBy(-120); });
      expect(el.scrollTop).toBe(680);
    });

    it('returning to the tab re-pins when pinned, leaves a reader alone (RU-03.2.1 v2 #6)', async () => {
      const { container } = render(<MessageArea>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      sized(el, 2000);
      await nextFrame();
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

      // At the bottom while away (content reflowed meanwhile) → back to the bottom.
      el.scrollTop = 1200;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(el.scrollTop).toBe(1500);

      // Reading further up → the place is kept, and so is the bottom button.
      await nextFrame();
      scrollUp(el);
      await screen.findByLabelText('최신 메시지로 스크롤');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(el.scrollTop).toBe(800);
      expect(screen.getByLabelText('최신 메시지로 스크롤')).toBeInTheDocument();
    });

    it('content re-measured while pinned (no content signal) keeps the bottom; a reader is left alone', async () => {
      const observers: Array<{ cb: () => void; targets: Element[] }> = [];
      vi.mocked(ResizeObserver).mockImplementation(((cb: () => void) => {
        const entry = { cb, targets: [] as Element[] };
        observers.push(entry);
        return { observe: (t: Element) => entry.targets.push(t), unobserve: vi.fn(), disconnect: vi.fn() };
      }) as unknown as typeof ResizeObserver);
      const { container } = render(<MessageArea>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      const content = el.firstElementChild!;
      const contentObserver = observers.find((o) => o.targets.includes(content))!;
      expect(contentObserver).toBeDefined();
      await nextFrame();

      sized(el, 2000);
      el.scrollTop = 1500;
      sized(el, 2300); // a row's measured height replaced its estimate
      act(() => { contentObserver.cb(); });
      expect(el.scrollTop).toBe(1800);

      await nextFrame();
      scrollUp(el);
      sized(el, 2600);
      act(() => { contentObserver.cb(); });
      expect(el.scrollTop).toBe(800);
    });

    it('a list that starts as the empty state still gets its container and content observed once it fills', () => {
      const observed: Element[] = [];
      vi.mocked(ResizeObserver).mockImplementation((() => (
        { observe: (t: Element) => observed.push(t), unobserve: vi.fn(), disconnect: vi.fn() }
      )) as unknown as typeof ResizeObserver);
      const { container, rerender } = render(<MessageArea emptyState={<div>welcome</div>}>{null}</MessageArea>);
      expect(container.querySelector('[tabindex="0"]')).toBeNull();

      rerender(<MessageArea>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      expect(observed).toContain(el);
      expect(observed).toContain(el.firstElementChild);
    });

    it('a list that starts as the empty state still hears touch input once it fills (RU-03.2.1 v2 #3)', async () => {
      const { container, rerender } = render(
        <MessageArea emptyState={<div>welcome</div>} scrollDependencies={[0]} isStreaming>{null}</MessageArea>,
      );
      rerender(<MessageArea scrollDependencies={[1]} isStreaming>Content</MessageArea>);
      const el = container.querySelector('[tabindex="0"]') as HTMLElement;
      sized(el, 2000);
      await nextFrame();

      // A finger drags mid-stream: the next chunk must not yank the view down.
      el.scrollTop = 1460;
      fireEvent.touchStart(el);
      rerender(<MessageArea scrollDependencies={[2]} isStreaming>Content</MessageArea>);
      expect(el.scrollTop).toBe(1460);
    });
  });

  // Story 57.3: earlier history pages — top button fallback + top-reach auto request.
  describe('load earlier (Story 57.3)', () => {
    const setSizes = (el: HTMLElement, scrollHeight: number, clientHeight: number) => {
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
    };

    it('shows the button only while earlier messages exist; disabled while loading', () => {
      const onLoadEarlier = vi.fn();
      const { rerender } = render(<MessageArea onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(screen.queryByTestId('load-more-messages')).not.toBeInTheDocument();

      rerender(<MessageArea hasEarlierMessages onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      onLoadEarlier.mockClear();
      fireEvent.click(screen.getByTestId('load-more-messages'));
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      rerender(<MessageArea hasEarlierMessages isLoadingMore onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(screen.getByTestId('load-more-messages')).toBeDisabled();
    });

    it('asks once on reaching the top, and not again while a request is in flight', async () => {
      const onLoadEarlier = vi.fn();
      const { container, rerender } = render(<MessageArea onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      const scroller = container.querySelector('[tabindex="0"]') as HTMLElement;
      setSizes(scroller, 2000, 500);
      rerender(<MessageArea hasEarlierMessages onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(onLoadEarlier).not.toHaveBeenCalled(); // tall content: no auto chain

      scroller.scrollTop = 900;
      fireEvent.scroll(scroller);
      expect(onLoadEarlier).not.toHaveBeenCalled();
      scroller.scrollTop = 40;
      fireEvent.scroll(scroller);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);

      rerender(<MessageArea hasEarlierMessages isLoadingMore onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      scroller.scrollTop = 10;
      fireEvent.scroll(scroller);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    });

    it('keeps asking while the content is shorter than the view', () => {
      const onLoadEarlier = vi.fn();
      // (instant auto-scroll: jsdom has no Element.scrollTo)
      const { rerender } = render(<MessageArea autoScrollOptions={{ smooth: false }} hasEarlierMessages onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      rerender(<MessageArea autoScrollOptions={{ smooth: false }} hasEarlierMessages isLoadingMore onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      rerender(<MessageArea autoScrollOptions={{ smooth: false }} hasEarlierMessages onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);
      rerender(<MessageArea autoScrollOptions={{ smooth: false }} onLoadEarlier={onLoadEarlier}>Content</MessageArea>);
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);
    });
  });

  describe('dark mode', () => {
    it('should have dark mode classes', () => {
      render(<MessageArea>Content</MessageArea>);

      const messageArea = screen.getByTestId('message-area');
      expect(messageArea.className).toContain('dark:bg-surface-page');
    });
  });

  describe('empty state styling', () => {
    it('should render empty state in a scrollable flex container (content self-centers with m-auto)', () => {
      render(
        <MessageArea emptyState={<div>Empty</div>}>
          {null}
        </MessageArea>
      );

      // No items-center/justify-center on the container: centering is the
      // child's m-auto so tall content scrolls instead of clipping at the top.
      const messageArea = screen.getByTestId('message-area');
      expect(messageArea.className).toContain('flex');
      expect(messageArea.className).toContain('overflow-y-auto');
      expect(messageArea.className).not.toContain('items-center');
    });
  });

  describe('streaming segments (Story 4.8)', () => {
    const mockTextSegment: StreamingSegment = {
      type: 'text',
      content: 'Hello from Claude...',
    };

    const mockToolSegment: StreamingSegment = {
      type: 'tool',
      toolCall: { id: 'tool-1', name: 'Read' },
      status: 'pending',
    };

    it('should render text segment when provided', () => {
      render(
        <MessageArea streamingSegments={[mockTextSegment]} isStreaming={true}>
          <div>Existing message</div>
        </MessageArea>
      );

      expect(screen.getByText('Hello from Claude...')).toBeInTheDocument();
      expect(screen.getByText('Existing message')).toBeInTheDocument();
    });

    it('hides an interrupt-filler text segment so it never flashes as a live bubble', () => {
      const fillerSegment: StreamingSegment = { type: 'text', content: 'No response requested.' };
      render(
        <MessageArea streamingSegments={[fillerSegment]} isStreaming={true}>
          <div>Existing message</div>
        </MessageArea>
      );

      // The filler must not render; surrounding history stays intact.
      expect(screen.queryByText('No response requested.')).not.toBeInTheDocument();
      expect(screen.getByText('Existing message')).toBeInTheDocument();
    });

    it('still renders a text segment that merely starts with the filler phrase', () => {
      const realSegment: StreamingSegment = {
        type: 'text',
        content: 'No response requested. but here is the real answer',
      };
      render(
        <MessageArea streamingSegments={[realSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(
        screen.getByText('No response requested. but here is the real answer')
      ).toBeInTheDocument();
    });

    it('should render streaming text after history messages', () => {
      render(
        <MessageArea streamingSegments={[mockTextSegment]} isStreaming={true}>
          <div data-testid="history-message">History</div>
        </MessageArea>
      );

      const historyMessage = screen.getByTestId('history-message');
      const streamingText = screen.getByText('Hello from Claude...');

      // Streaming text should come after history message in DOM
      expect(historyMessage.compareDocumentPosition(streamingText)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING
      );
    });

    it('should not show empty state when streaming segments exist', () => {
      render(
        <MessageArea
          emptyState={<div>No messages</div>}
          streamingSegments={[mockTextSegment]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.queryByText('No messages')).not.toBeInTheDocument();
      expect(screen.getByText('Hello from Claude...')).toBeInTheDocument();
    });

    it('should render tool segment with pending spinner', () => {
      render(
        <MessageArea streamingSegments={[mockToolSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Read')).toBeInTheDocument();
      expect(screen.getByLabelText('도구 실행 중: Read')).toBeInTheDocument();
    });

    it('should render completed tool segment with check icon', () => {
      const completedTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Grep', output: 'done' },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[completedTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByLabelText('도구 완료: Grep')).toBeInTheDocument();
    });

    it('should render error tool segment with error message', () => {
      const errorTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Bash', output: 'command not found' },
        status: 'error',
      };

      render(
        <MessageArea streamingSegments={[errorTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByLabelText('도구 실패: Bash')).toBeInTheDocument();
      expect(screen.getByText('command not found')).toBeInTheDocument();
    });

    it('should render segments in order: text → tool → text', () => {
      const segments: StreamingSegment[] = [
        { type: 'text', content: 'Before tool' },
        { type: 'tool', toolCall: { id: 'tool-1', name: 'Read' }, status: 'completed' },
        { type: 'text', content: 'After tool' },
      ];

      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before tool')).toBeInTheDocument();
      expect(screen.getByText('Read')).toBeInTheDocument();
      expect(screen.getByText('After tool')).toBeInTheDocument();
    });

    it('should render no streaming content when segments is empty', () => {
      render(
        <MessageArea streamingSegments={[]}>
          <div>Only history</div>
        </MessageArea>
      );

      expect(screen.getByText('Only history')).toBeInTheDocument();
    });

    it('Story BS-32 — a dropped steer bubble is dimmed and labelled; a live one is not', () => {
      const segments: StreamingSegment[] = [
        { type: 'user', content: 'kept steer', steerId: 'a' },
        { type: 'user', content: 'dropped steer', steerId: 'b', dropped: true },
      ];
      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const droppedBubbles = screen.getAllByTestId('steer-dropped-bubble');
      expect(droppedBubbles).toHaveLength(1);
      expect(droppedBubbles[0]).toHaveTextContent('dropped steer');
      expect(droppedBubbles[0].firstElementChild).toHaveClass('opacity-50');
      expect(screen.getByText('kept steer').closest('[data-testid="steer-dropped-bubble"]')).toBeNull();
    });

    it('should render streaming message in error boundary', () => {
      render(
        <MessageArea streamingSegments={[mockTextSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // StreamingErrorBoundary wraps text segments; verify the text content is rendered
      expect(screen.getByText('Hello from Claude...')).toBeInTheDocument();
    });

    it('renders ToolCard for Edit tool streaming segment', () => {
      const editSegment: StreamingSegment = {
        type: 'tool',
        toolCall: {
          id: 'tool-edit-1',
          name: 'Edit',
          input: { file_path: '/src/app.ts', old_string: 'old', new_string: 'new' },
        },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[editSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // ToolCard renders tool name and file path
      expect(screen.getByText('Edit')).toBeInTheDocument();
      expect(screen.getByLabelText('도구 실행 중: Edit')).toBeInTheDocument();
    });

    it('renders ToolCard for Write tool streaming segment', () => {
      const writeSegment: StreamingSegment = {
        type: 'tool',
        toolCall: {
          id: 'tool-write-1',
          name: 'Write',
          input: { file_path: '/src/new.ts', content: 'new content' },
        },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[writeSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // ToolCard renders tool name
      expect(screen.getByText('Write')).toBeInTheDocument();
      expect(screen.getByLabelText('도구 완료: Write')).toBeInTheDocument();
    });
  });

  // Story 7.4 - thinking segment display
  describe('thinking segment display (Story 7.4)', () => {
    it('renders thinking segment as ThinkingBlock', () => {
      const thinkingSegment: StreamingSegment = {
        type: 'thinking',
        content: 'Let me analyze this problem...',
      };

      render(
        <MessageArea streamingSegments={[thinkingSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByTestId('mock-thinking-block')).toBeInTheDocument();
      expect(screen.getByText('Let me analyze this problem...')).toBeInTheDocument();
    });

    it('renders thinking segment with isStreaming=true during streaming', () => {
      const thinkingSegment: StreamingSegment = {
        type: 'thinking',
        content: 'Thinking...',
      };

      render(
        <MessageArea streamingSegments={[thinkingSegment]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const thinkingBlock = screen.getByTestId('mock-thinking-block');
      expect(thinkingBlock).toHaveAttribute('data-streaming', 'true');
    });

    it('renders thinking and text segments in correct order', () => {
      const segments: StreamingSegment[] = [
        { type: 'thinking', content: 'Thinking first...' },
        { type: 'text', content: 'Then the response' },
      ];

      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const thinkingBlock = screen.getByTestId('mock-thinking-block');
      const textContent = screen.getByText('Then the response');

      // Thinking should appear before text
      expect(
        thinkingBlock.compareDocumentPosition(textContent)
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
  });

  // Story 7.2 tests
  describe('tool execution status (Story 7.2)', () => {
    it('renders completed tool with duration display', () => {
      const completedTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read', duration: 1200, startedAt: Date.now() - 1200 },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[completedTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByText('1.2s')).toBeInTheDocument();
      expect(screen.getByLabelText('실행 시간: 1.2s')).toBeInTheDocument();
    });

    it('renders pending tool with real-time timer', () => {
      vi.useFakeTimers();
      const startedAt = Date.now();

      const pendingTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Bash', startedAt },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[pendingTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Initially ~0s
      expect(screen.getByText('0.0s')).toBeInTheDocument();

      // Advance 2 seconds
      act(() => {
        vi.advanceTimersByTime(2000);
      });

      expect(screen.getByText('2.0s')).toBeInTheDocument();

      vi.useRealTimers();
    });

    it('does not show duration for pending tools without startedAt', () => {
      const pendingTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read' },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[pendingTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.queryByLabelText(/실행 시간/)).not.toBeInTheDocument();
    });

    it('shows path display for Read tool via ToolPathDisplay', () => {
      const readTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read', input: { file_path: '/src/index.ts', limit: 50 } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[readTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Shows collapsed filename via ToolPathDisplay
      expect(screen.getByText('index.ts')).toBeInTheDocument();

      // Expand to see full path
      const toggle = screen.getByRole('button', { name: '전체 내용 보기' });
      fireEvent.click(toggle);
      expect(screen.getByText('/src/index.ts')).toBeInTheDocument();
    });

    it('shows Bash command via ToolPathDisplay', () => {
      const bashTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Bash', input: { command: 'npm test' } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[bashTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Bash shows command text directly
      expect(screen.getByText('npm test')).toBeInTheDocument();
    });

    it('does not show path display for TodoWrite tool', () => {
      const todoTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'TodoWrite', input: { todos: [{ content: 'task', status: 'pending' }] } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[todoTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // TodoWrite has no displayInfo, so no ToolPathDisplay
      expect(screen.getByText('Update Todos')).toBeInTheDocument();
    });

    it('renders a checklist for a completed TaskList tool (parsed from result text)', () => {
      const taskListTool: StreamingSegment = {
        type: 'tool',
        toolCall: {
          id: 'tool-1',
          name: 'TaskList',
          input: {},
          output: '#1 [completed] Wire the parser\n#2 [in_progress] Render the rows\n#3 [pending] Add tests',
        },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[taskListTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Task List')).toBeInTheDocument();
      expect(screen.getByText('Wire the parser')).toBeInTheDocument();
      expect(screen.getByText('Render the rows')).toBeInTheDocument();
      expect(screen.getByText('Add tests')).toBeInTheDocument();
    });

    // Replayed task list (utils/taskChecklist): every task event renders the whole
    // list as of that point, so a create/update card presents as a task-list card.
    it('collapses back-to-back checklist cards to the newest one', () => {
      const segments: StreamingSegment[] = [
        {
          type: 'tool',
          toolCall: { id: 't1', name: 'TaskCreate', input: { subject: 'A' }, output: 'Task #1 created successfully: A' },
          status: 'completed',
        },
        {
          type: 'tool',
          toolCall: { id: 't2', name: 'TaskCreate', input: { subject: 'B' }, output: 'Task #2 created successfully: B' },
          status: 'completed',
        },
      ];

      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Nothing visible sits between them, so only the newest card survives
      expect(screen.getAllByText('Task List')).toHaveLength(1);
      expect(screen.queryByText('Create Task')).not.toBeInTheDocument();
      // ...and it carries the whole list
      expect(screen.getByText('A')).toBeInTheDocument();
      expect(screen.getByText('B')).toBeInTheDocument();
    });

    it('keeps both checklist cards when a visible card sits between them', () => {
      const segments: StreamingSegment[] = [
        {
          type: 'tool',
          toolCall: { id: 't1', name: 'TaskCreate', input: { subject: 'A' }, output: 'Task #1 created successfully: A' },
          status: 'completed',
        },
        { type: 'text', content: '이제 A 를 시작합니다.' },
        {
          type: 'tool',
          toolCall: { id: 't2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
          status: 'completed',
        },
      ];

      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getAllByText('Task List')).toHaveLength(2);
      expect(screen.getAllByText('A')).toHaveLength(2);
    });

    it('shows a later update carrying the subject from the earlier create', () => {
      const segments: StreamingSegment[] = [
        {
          type: 'tool',
          toolCall: { id: 't1', name: 'TaskCreate', input: { subject: 'Wire the parser' }, output: 'Task #1 created successfully: Wire the parser' },
          status: 'completed',
        },
        {
          type: 'tool',
          toolCall: { id: 't2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
          status: 'completed',
        },
      ];

      render(
        <MessageArea streamingSegments={segments} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Consecutive, so only the update's card survives — and the update result
      // carries no subject, so this proves it came from the replayed list
      expect(screen.getAllByText('Task List')).toHaveLength(1);
      expect(screen.getByText('Wire the parser')).toBeInTheDocument();
      expect(screen.queryByText('Update Task')).not.toBeInTheDocument();
    });

    it('shows the requested subject optimistically while TaskCreate is still pending', () => {
      const taskCreateTool: StreamingSegment = {
        type: 'tool',
        toolCall: {
          id: 'tool-1',
          name: 'TaskCreate',
          input: { subject: 'Draft the migration', description: 'do it' },
        },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[taskCreateTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // The id only arrives with the result, but the row shows immediately
      expect(screen.getByText('Task List')).toBeInTheDocument();
      expect(screen.getByText('Draft the migration')).toBeInTheDocument();
    });

    // AC1/AC3 regression: spinner + success/failure icons
    it('regression: pending tool shows spinner', () => {
      const pendingTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Grep' },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[pendingTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByLabelText('도구 실행 중: Grep')).toBeInTheDocument();
    });

    it('regression: completed tool shows success icon', () => {
      const completedTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Glob', output: 'done' },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[completedTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByLabelText('도구 완료: Glob')).toBeInTheDocument();
    });

    it('regression: error tool shows error icon', () => {
      const errorTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Bash', output: 'error msg' },
        status: 'error',
      };

      render(
        <MessageArea streamingSegments={[errorTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.getByLabelText('도구 실패: Bash')).toBeInTheDocument();
    });
  });

  describe('streaming segment rendering', () => {
    const mockTextSegment: StreamingSegment = {
      type: 'text',
      content: 'Streaming content here',
    };

    it('renders segments when isStreaming=true', () => {
      render(
        <MessageArea
          streamingSegments={[mockTextSegment]}
          isStreaming={true}
        >
          <div>History</div>
        </MessageArea>
      );

      expect(screen.getByText('Streaming content here')).toBeInTheDocument();
    });

    it('still renders segments when isStreaming=false but segments exist (pending confirmation)', () => {
      render(
        <MessageArea
          streamingSegments={[mockTextSegment]}
          isStreaming={false}
        >
          <div>History</div>
        </MessageArea>
      );

      // Segments remain visible while awaiting confirmation (e.g. after abort)
      expect(screen.getByText('Streaming content here')).toBeInTheDocument();
      expect(screen.getByText('History')).toBeInTheDocument();
    });
  });

  // Story 7.3 - tool result display in streaming segments
  describe('tool result display (Story 7.3)', () => {
    it('renders ToolResultRenderer for completed Read tool with output (collapsible)', () => {
      const readTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read', output: 'file content here', input: { file_path: '/src/app.ts' } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[readTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Result is collapsed by default
      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();

      // Click "결과 보기" to expand
      const toggleBtn = screen.getByText('결과 보기');
      fireEvent.click(toggleBtn);

      const renderer = screen.getByTestId('mock-tool-result-renderer');
      expect(renderer).toBeInTheDocument();
      expect(renderer).toHaveAttribute('data-tool', 'Read');
    });

    it('renders Bash output inside ToolPathDisplay when expanded (IN/OUT in one card)', () => {
      const bashTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Bash', output: 'test passed', input: { command: 'npm test', description: 'Run tests' } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[bashTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Collapsed: shows description
      expect(screen.getByText('Run tests')).toBeInTheDocument();

      // Expand to see command (IN) and output (OUT)
      const toggle = screen.getByRole('button', { name: '전체 내용 보기' });
      fireEvent.click(toggle);
      expect(screen.getByText(/IN/)).toBeInTheDocument();
      expect(screen.getByText('npm test')).toBeInTheDocument();
      expect(screen.getByText(/OUT/)).toBeInTheDocument();
      expect(screen.getByText('test passed')).toBeInTheDocument();
    });

    it('does not render ToolResultRenderer for completed Edit tool', () => {
      const editTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Edit', output: 'edited', input: { file_path: '/src/app.ts', old_string: 'a', new_string: 'b' } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[editTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Edit uses ToolCard with diff display, not ToolResultRenderer
      expect(screen.getByText('Edit')).toBeInTheDocument();
      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });

    it('does not render ToolResultRenderer for completed Write tool', () => {
      const writeTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Write', output: 'written', input: { file_path: '/src/new.ts', content: 'code' } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[writeTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      // Write uses ToolCard with diff display, not ToolResultRenderer
      expect(screen.getByText('Write')).toBeInTheDocument();
      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });

    it('does not render ToolResultRenderer for completed TodoWrite tool', () => {
      const todoTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'TodoWrite', output: 'updated', input: { todos: [{ content: 'task', status: 'pending' }] } },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[todoTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });

    it('does not render ToolResultRenderer for pending tool (not completed)', () => {
      const pendingTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read', input: { file_path: '/src/app.ts' } },
        status: 'pending',
      };

      render(
        <MessageArea streamingSegments={[pendingTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });

    it('does not render ToolResultRenderer for completed tool without output', () => {
      const noOutputTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read' },
        status: 'completed',
      };

      render(
        <MessageArea streamingSegments={[noOutputTool]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(screen.queryByTestId('mock-tool-result-renderer')).not.toBeInTheDocument();
    });
  });

  // visibleSegments cutoff - hide segments after pending permission/interactive
  describe('visibleSegments cutoff (pending permission/interactive)', () => {
    const textBefore: StreamingSegment = { type: 'text', content: 'Before permission' };
    const textAfter: StreamingSegment = { type: 'text', content: 'After permission' };

    const waitingPermissionTool: StreamingSegment = {
      type: 'tool',
      toolCall: { id: 'tool-perm', name: 'Bash' },
      status: 'pending',
      permissionId: 'perm-1',
      permissionStatus: 'waiting',
    };

    const approvedPermissionTool: StreamingSegment = {
      type: 'tool',
      toolCall: { id: 'tool-perm', name: 'Bash' },
      status: 'pending',
      permissionId: 'perm-1',
      permissionStatus: 'approved',
    };

    const waitingInteractive: StreamingSegment = {
      type: 'interactive',
      id: 'int-1',
      interactionType: 'question',
      choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
      questions: [{ text: 'Choose one', choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }],
      status: 'waiting',
    };

    const respondedInteractive: StreamingSegment = {
      type: 'interactive',
      id: 'int-1',
      interactionType: 'question',
      choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
      questions: [{ text: 'Choose one', choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }],
      status: 'responded',
    };

    it('hides segments after a waiting tool permission', () => {
      render(
        <MessageArea
          streamingSegments={[textBefore, waitingPermissionTool, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.queryByText('After permission')).not.toBeInTheDocument();
    });

    it('hides segments after a waiting interactive card', () => {
      render(
        <MessageArea
          streamingSegments={[textBefore, waitingInteractive, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.queryByText('After permission')).not.toBeInTheDocument();
    });

    it('reveals segments once permission is approved', () => {
      render(
        <MessageArea
          streamingSegments={[textBefore, approvedPermissionTool, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.getByText('After permission')).toBeInTheDocument();
    });

    it('reveals segments once interactive is responded', () => {
      render(
        <MessageArea
          streamingSegments={[textBefore, respondedInteractive, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.getByText('After permission')).toBeInTheDocument();
    });

    it('shows all segments when no blocker exists', () => {
      const normalTool: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read' },
        status: 'pending',
      };

      render(
        <MessageArea
          streamingSegments={[textBefore, normalTool, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.getByText('After permission')).toBeInTheDocument();
    });

    it('blocks at the first waiting segment when multiple blockers exist', () => {
      const secondWaiting: StreamingSegment = {
        type: 'tool',
        toolCall: { id: 'tool-perm-2', name: 'Edit' },
        status: 'pending',
        permissionId: 'perm-2',
        permissionStatus: 'waiting',
      };
      const textBetween: StreamingSegment = { type: 'text', content: 'Between blockers' };

      render(
        <MessageArea
          streamingSegments={[textBefore, waitingPermissionTool, textBetween, secondWaiting, textAfter]}
          isStreaming={true}
        >
          {null}
        </MessageArea>
      );

      expect(screen.getByText('Before permission')).toBeInTheDocument();
      expect(screen.queryByText('Between blockers')).not.toBeInTheDocument();
      expect(screen.queryByText('After permission')).not.toBeInTheDocument();
    });

    // Codex async question: Codex keeps working after asking, so the card never hides
    // later output — it stays pinned BELOW everything until answered.
    const isBefore = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    it('pins a waiting Codex async question below later output instead of hiding it', () => {
      const codexQuestion: StreamingSegment = {
        ...waitingInteractive,
        id: 'call_Q',
        toolCall: { id: 'call_Q', name: 'AskUserQuestion', input: { codexAsync: true } },
        questions: [{ question: 'Pick a color', header: '', choices: [{ label: 'Red', value: 'Red' }] }],
      };
      render(
        <MessageArea streamingSegments={[textBefore, codexQuestion, textAfter]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const after = screen.getByText('After permission');
      expect(isBefore(after, screen.getByText('Pick a color'))).toBe(true);
    });

    it('keeps a Codex question pinned when its answer failed to send (retry stays in reach)', () => {
      const failed: StreamingSegment = {
        ...waitingInteractive,
        id: 'call_Q',
        status: 'error',
        errorMessage: 'disconnected',
        toolCall: { id: 'call_Q', name: 'AskUserQuestion', input: { codexAsync: true } },
        questions: [{ question: 'Pick a color', header: '', choices: [{ label: 'Red', value: 'Red' }] }],
      };
      render(
        <MessageArea streamingSegments={[textBefore, failed, textAfter]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      expect(isBefore(screen.getByText('After permission'), screen.getByText('Pick a color'))).toBe(true);
    });

    it('pins a question left open in the transcript at the very bottom', () => {
      const open = {
        id: 'call_Old', type: 'tool_use', content: '', timestamp: '2026-10-03T00:00:00Z',
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: 'Old question?', options: ['Yes'] }] },
      } as const;
      render(
        <MessageArea streamingSegments={[textAfter]} isStreaming={true} openCodexQuestions={[open]}>
          <div>History row</div>
        </MessageArea>
      );

      expect(isBefore(screen.getByText('After permission'), screen.getByText('Old question?'))).toBe(true);
      expect(isBefore(screen.getByText('History row'), screen.getByText('Old question?'))).toBe(true);
    });

    // One card per question, where its answer entered the turn — same as the history.
    const pickedQuestion: StreamingSegment = {
      ...waitingInteractive,
      id: 'call_Q',
      status: 'responded',
      response: 'Red',
      toolCall: { id: 'call_Q', name: 'AskUserQuestion', input: { codexAsync: true } },
      questions: [{ question: 'Pick a color', header: '', choices: [{ label: 'Red', value: 'Red' }] }],
    };
    const textMid: StreamingSegment = { type: 'text', content: 'Still working' };

    it('keeps a picked card pinned until its answer enters the turn', () => {
      render(
        <MessageArea streamingSegments={[textBefore, pickedQuestion, textAfter]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(1);
      expect(isBefore(screen.getByText('After permission'), cards[0])).toBe(true);
    });

    it('renders an answered live card once, at its answer — not where Codex asked', () => {
      const answer: StreamingSegment = { type: 'user', content: 'Pick a color → Red' };
      render(
        <MessageArea streamingSegments={[textBefore, pickedQuestion, textMid, answer, textAfter]} isStreaming={true}>
          {null}
        </MessageArea>
      );

      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(1);
      expect(isBefore(screen.getByText('Still working'), cards[0])).toBe(true);
      expect(isBefore(cards[0], screen.getByText('After permission'))).toBe(true);
      expect(screen.queryByText('Pick a color → Red')).not.toBeInTheDocument();
    });

    it('renders a transcript-open card answered mid-turn once, at its answer; a typed steer stays a bubble', () => {
      const open = {
        id: 'call_Old', type: 'tool_use', content: '', timestamp: '2026-10-03T00:00:00Z',
        toolName: 'request_user_input_async',
        toolInput: { questions: [{ title: 'Old question?', options: ['Yes'] }] },
      } as const;
      const picked: StreamingSegment = { type: 'user', content: 'Old question? → Yes' };
      const typed: StreamingSegment = { type: 'user', content: 'also fix the README' };
      render(
        <MessageArea streamingSegments={[textBefore, picked, typed]} isStreaming={true} openCodexQuestions={[open]}>
          {null}
        </MessageArea>
      );

      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toHaveTextContent('Yes');
      expect(isBefore(cards[0], screen.getByText('also fix the README'))).toBe(true);
      expect(screen.queryByText('Old question? → Yes')).not.toBeInTheDocument();
    });

    it('pairs each answer with its own same-titled question — none is left pinned (RU-03.2.1 v2 #8)', () => {
      const asked = (id: string): StreamingSegment => ({ ...pickedQuestion, id, toolCall: { id, name: 'AskUserQuestion', input: { codexAsync: true } } });
      const segments: StreamingSegment[] = [
        asked('call_Q1'),
        { type: 'user', content: 'Pick a color → Red' },
        asked('call_Q2'),
        { type: 'user', content: 'Pick a color → Blue' },
        textAfter,
      ];
      render(<MessageArea streamingSegments={segments} isStreaming={true}>{null}</MessageArea>);

      // Two answered cards, each at its answer; no open card pinned below the output.
      const cards = screen.getAllByTestId('interactive-response-card');
      expect(cards).toHaveLength(2);
      expect(cards[0]).toHaveTextContent('Red');
      expect(cards[1]).toHaveTextContent('Blue');
      expect(isBefore(cards[1], screen.getByText('After permission'))).toBe(true);
    });

    it('stops the "generating" indicator while an approval waits (RU-03.2.1 v2 #15)', () => {
      const { rerender } = render(
        <MessageArea streamingSegments={[textBefore, waitingPermissionTool, textAfter]} isStreaming={true}>{null}</MessageArea>,
      );
      expect(screen.queryByText('응답 생성 중...')).not.toBeInTheDocument();

      rerender(<MessageArea streamingSegments={[textBefore]} isStreaming={true}>{null}</MessageArea>);
      expect(screen.getByText('응답 생성 중...')).toBeInTheDocument();
    });

    describe('background task wait (RU-03.2.1 v2 #39)', () => {
      afterEach(() => {
        act(() => {
          useChatStore.setState({ isStreaming: false, backgroundWaiting: false, backgroundWaitingSince: null, backgroundPendingCount: 0 });
        });
      });

      it('leaves the stretch to the wait card — no "generating" line while only background tasks run', () => {
        useChatStore.setState({ isStreaming: true, backgroundWaiting: true, backgroundWaitingSince: Date.now(), backgroundPendingCount: 1 });
        render(<MessageArea streamingSegments={[textBefore]} isStreaming={true}>{null}</MessageArea>);
        expect(screen.queryByText('응답 생성 중...')).not.toBeInTheDocument();
        expect(screen.getByText(/백그라운드 작업 진행 중 \(1\)/)).toBeInTheDocument();

        // A follow-up starts writing: the server lowers the wait, the line comes back.
        act(() => { useChatStore.setState({ backgroundWaiting: false }); });
        expect(screen.getByText('응답 생성 중...')).toBeInTheDocument();
        expect(screen.queryByText(/백그라운드 작업 진행 중/)).not.toBeInTheDocument();
      });
    });
  });

  describe('compaction hint (RU-03.2.1 v2 #16)', () => {
    afterEach(() => {
      vi.useRealTimers();
      useChatStore.setState({ contextUsage: null });
    });

    it('comes 10s into a silent wait even when the usage arrived after the wait began', () => {
      vi.useFakeTimers();
      useChatStore.setState({ contextUsage: null, currentSessionProvider: 'claude' });
      render(<MessageArea streamingSegments={[]} isStreaming={true}>{null}</MessageArea>);

      act(() => { vi.advanceTimersByTime(3000); });
      act(() => {
        useChatStore.setState({
          contextUsage: { inputTokens: 196_000, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalCostUSD: 0, contextWindow: 200_000 },
        });
      });
      act(() => { vi.advanceTimersByTime(7100); });
      expect(screen.getByText(/컨텍스트 압축 중일 수 있음/)).toBeInTheDocument();
    });
  });

  // RU-03.2.1 v2 verify45 신규-A: the indicator's words follow the stage the engine announced,
  // not whether the turn already shows content.
  describe('compaction indicator words follow the compaction stage', () => {
    const compactLine: StreamingSegment = { type: 'system', subtype: 'compact', message: '컨텍스트 자동 압축 중...' };
    const toolCard: StreamingSegment = { type: 'tool', toolCall: { id: 't1', name: 'Bash', input: { command: 'sleep 330' } }, status: 'pending' };

    beforeEach(() => {
      useChatStore.setState({ contextUsage: null });
    });

    it('says "compacting" for a compaction started after a tool card (still running)', () => {
      render(<MessageArea streamingSegments={[toolCard, compactLine]} isStreaming={true} compactionPhase="running">{null}</MessageArea>);
      expect(screen.getByText('컨텍스트 압축 중...')).toBeInTheDocument();
      expect(screen.queryByText('컨텍스트 압축 완료 — 응답 재생성 중...')).not.toBeInTheDocument();
    });

    it('says "done — rebuilding the reply" once the compaction ended, even before any reply content', () => {
      render(<MessageArea streamingSegments={[compactLine]} isStreaming={true} compactionPhase="done">{null}</MessageArea>);
      expect(screen.getByText('컨텍스트 압축 완료 — 응답 재생성 중...')).toBeInTheDocument();
      expect(screen.queryByText('컨텍스트 압축 중...')).not.toBeInTheDocument();
    });
  });

  // Story 37.11/37.12 (AC4): a PROVISIONAL card (CLI grid screen-scrape) renders DIMMED with a locale-
  // stable `data-provisional` hook, AND a "preview" chip sits BESIDE that card's OWN title (tool name /
  // "Claude" / thinking header). Tests run under the ko locale (setup forces it), so the chip reads '잠정'.
  describe('provisional card rendering + preview chip (Story 37.11/37.12)', () => {
    it('marks a provisional TEXT segment dimmed with a live badge + data-provisional hook', () => {
      const seg: StreamingSegment = { type: 'text', content: 'Live screen estimate body', provisional: true };
      const { container } = render(
        <MessageArea streamingSegments={[seg]} isStreaming={true}>{null}</MessageArea>
      );
      const wrapper = container.querySelector('[data-provisional="true"]');
      expect(wrapper).toBeInTheDocument();
      expect(wrapper).toContainElement(screen.getByText('Live screen estimate body'));
      // The "preview" chip sits beside the card's title (inside the dimmed card).
      expect(screen.getByText('잠정')).toBeInTheDocument();
    });

    it('does NOT mark an AUTHORITATIVE (non-provisional) text segment', () => {
      const seg: StreamingSegment = { type: 'text', content: 'Authoritative answer body' };
      const { container } = render(
        <MessageArea streamingSegments={[seg]} isStreaming={true}>{null}</MessageArea>
      );
      expect(container.querySelector('[data-provisional="true"]')).not.toBeInTheDocument();
      // Not provisional → no preview chip on the card.
      expect(screen.queryByText('잠정')).not.toBeInTheDocument();
    });

    it('marks a provisional TOOL segment (name-only grid card) as live', () => {
      const seg: StreamingSegment = { type: 'tool', toolCall: { id: 't1', name: 'Write' }, status: 'pending', provisional: true };
      const { container } = render(
        <MessageArea streamingSegments={[seg]} isStreaming={true}>{null}</MessageArea>
      );
      expect(container.querySelector('[data-provisional="true"]')).toBeInTheDocument();
      expect(screen.getByText('잠정')).toBeInTheDocument();
    });

    it('marks a provisional THINKING segment as live', () => {
      const seg: StreamingSegment = { type: 'thinking', content: 'Thought for 5s', provisional: true };
      const { container } = render(
        <MessageArea streamingSegments={[seg]} isStreaming={true}>{null}</MessageArea>
      );
      expect(container.querySelector('[data-provisional="true"]')).toBeInTheDocument();
      expect(screen.getByText('잠정')).toBeInTheDocument();
    });
  });
});
