/**
 * TaskNotificationCard — short status lines stay an inline pill; a long agent
 * report collapses into a disclosure box whose body renders as markdown.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { TaskNotificationCard } from '../TaskNotificationCard';
import { useMessageStore } from '../../stores/messageStore';
import { ScrollProvider, type ScrollContextValue } from '../../contexts/ScrollContext';

vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div data-testid="markdown-renderer">{content}</div>
  ),
}));

const LONG_REPORT = [
  '## 발견',
  '',
  '- [critical] 첫 번째 발견 사항에 대한 자세한 설명이 들어갑니다.',
  '- [should-fix] 두 번째 발견 사항.',
].join('\n');

describe('TaskNotificationCard', () => {
  it('renders a short summary as the original inline pill without markdown', () => {
    render(<TaskNotificationCard status="completed" summary="짧은 한 줄 요약" />);

    expect(screen.getByText(/Agent 작업 completed: 짧은 한 줄 요약/)).toBeInTheDocument();
    expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Agent 작업/ })).not.toBeInTheDocument();
  });

  it('collapses a multi-line report into a disclosure box with a one-line preview', () => {
    render(<TaskNotificationCard status="completed" summary={LONG_REPORT} />);

    const toggle = screen.getByRole('button', { name: /Agent 작업 completed/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // Preview strips leading markdown markers from the first non-empty line.
    expect(toggle).toHaveTextContent('발견');
    expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument();
  });

  it('expands to markdown-rendered body and collapses back on toggle', () => {
    render(<TaskNotificationCard status="completed" summary={LONG_REPORT} />);

    const toggle = screen.getByRole('button', { name: /Agent 작업 completed/ });
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('첫 번째 발견 사항');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('markdown-renderer')).not.toBeInTheDocument();
  });

  it('treats a single line over the length threshold as a report too', () => {
    const longLine = '가'.repeat(240);
    render(<TaskNotificationCard status="completed" summary={longLine} />);

    expect(screen.getByRole('button', { name: /Agent 작업 completed/ })).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`Agent 작업 completed: ${longLine}`))).not.toBeInTheDocument();
  });

  it('report mode keeps the scroll-to-card action as a dedicated button when toolUseId exists', () => {
    render(<TaskNotificationCard status="completed" summary={LONG_REPORT} toolUseId="tu-1" />);

    expect(screen.getByRole('button', { name: 'Agent 카드로 이동' })).toBeInTheDocument();
  });

  it('report mode omits the scroll-to-card button without toolUseId', () => {
    render(<TaskNotificationCard status="completed" summary={LONG_REPORT} />);

    expect(screen.queryByRole('button', { name: 'Agent 카드로 이동' })).not.toBeInTheDocument();
  });

  it('left-aligns both forms so they line up with the tool cards around them', () => {
    const inline = render(<TaskNotificationCard status="completed" summary="짧은 한 줄 요약" />);
    expect(inline.container.firstChild).toHaveClass('justify-start');

    const report = render(<TaskNotificationCard status="completed" summary={LONG_REPORT} />);
    expect(report.container.firstChild).toHaveClass('justify-start');
  });

  it('keeps failed tone for report mode (red bucket, not green)', () => {
    const { container } = render(<TaskNotificationCard status="failed" summary={LONG_REPORT} />);

    expect(container.querySelector('.border-red-200')).not.toBeNull();
  });

  // Story 57.3: the tool card may sit before the loaded history window.
  describe('jump to a card outside the history window', () => {
    const original = useMessageStore.getState().requestEarlierMessages;
    afterEach(() => {
      useMessageStore.setState({ windowStart: 0, requestEarlierMessages: original });
      document.body.querySelectorAll('[id^="tool-"]').forEach((el) => el.remove());
    });

    it('asks for the page reaching the card, then scrolls to it once rendered', async () => {
      const scrollIntoView = vi.fn();
      const request = vi.fn(async (toolUseId?: string) => {
        const el = document.createElement('div');
        el.id = `tool-${toolUseId}`;
        el.scrollIntoView = scrollIntoView;
        document.body.appendChild(el);
        return true;
      });
      useMessageStore.setState({ windowStart: 40, requestEarlierMessages: request });
      render(<TaskNotificationCard status="completed" summary="done" toolUseId="tu-far" />);

      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));
      await waitFor(() => expect(request).toHaveBeenCalledWith('tu-far'));
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    });

    it('stays silent when nothing earlier exists or the page did not arrive', async () => {
      const request = vi.fn(async () => false);
      useMessageStore.setState({ windowStart: 0, requestEarlierMessages: request });
      const { unmount } = render(<TaskNotificationCard status="completed" summary="done" toolUseId="tu-x" />);
      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));
      await act(async () => {});
      expect(request).not.toHaveBeenCalled();
      unmount();

      useMessageStore.setState({ windowStart: 40 });
      render(<TaskNotificationCard status="completed" summary="done" toolUseId="tu-x" />);
      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));
      await waitFor(() => expect(request).toHaveBeenCalledWith('tu-x'));
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    });

    it('a card already on screen is scrolled to without any request', async () => {
      const request = vi.fn(async () => true);
      useMessageStore.setState({ windowStart: 40, requestEarlierMessages: request });
      const el = document.createElement('div');
      el.id = 'tool-tu-here';
      el.scrollIntoView = vi.fn();
      document.body.appendChild(el);
      render(<TaskNotificationCard status="completed" summary="done" toolUseId="tu-here" />);
      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));
      await waitFor(() => expect(el.scrollIntoView).toHaveBeenCalled());
      expect(request).not.toHaveBeenCalled();
    });
  });

  // Story 57.4: inside the message list the jump goes through the scroll API, which
  // reaches a card the virtualized list has not mounted. "Not found" now means "not in
  // the loaded list" (the API resolves null), not "not in the document".
  describe('jump through the scroll API (Story 57.4)', () => {
    const original = useMessageStore.getState().requestEarlierMessages;
    afterEach(() => {
      useMessageStore.setState({ windowStart: 0, requestEarlierMessages: original });
    });

    const renderWith = (scrollToElement: ScrollContextValue['scrollToElement']) => render(
      <ScrollProvider value={{ scrollToElement, scrollToBottom: vi.fn(), adjustScrollBy: vi.fn() }}>
        <TaskNotificationCard status="completed" summary="done" toolUseId="tu-in" />
      </ScrollProvider>,
    );

    const cardElement = () => {
      const wrapper = document.createElement('div');
      wrapper.id = 'tool-tu-in';
      const card = document.createElement('div');
      card.setAttribute('data-tool-card', '');
      wrapper.appendChild(card);
      return { wrapper, card };
    };

    it('a card inside the window but not mounted: jumps without asking for an earlier page, highlights the resolved element', async () => {
      const request = vi.fn(async () => true);
      useMessageStore.setState({ windowStart: 40, requestEarlierMessages: request });
      const { wrapper, card } = cardElement();
      const scrollToElement = vi.fn(async () => wrapper);
      renderWith(scrollToElement);

      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));

      await waitFor(() => expect(card).toHaveClass('ring-2'));
      expect(scrollToElement).toHaveBeenCalledWith('tool-tu-in', { block: 'center', smooth: true });
      expect(request).not.toHaveBeenCalled();
    });

    it('a card before the window: asks for the page reaching it, then jumps through the same API', async () => {
      const { wrapper, card } = cardElement();
      let loaded = false;
      const request = vi.fn(async () => { loaded = true; return true; });
      useMessageStore.setState({ windowStart: 40, requestEarlierMessages: request });
      const scrollToElement = vi.fn(async () => (loaded ? wrapper : null));
      renderWith(scrollToElement);

      fireEvent.click(screen.getByRole('button', { name: /Agent 작업 completed/ }));

      await waitFor(() => expect(request).toHaveBeenCalledWith('tu-in'));
      await waitFor(() => expect(card).toHaveClass('ring-2'));
      expect(scrollToElement).toHaveBeenCalledTimes(2);
    });
  });
});
