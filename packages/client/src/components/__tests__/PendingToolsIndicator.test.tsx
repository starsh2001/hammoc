/**
 * PendingToolsIndicator Tests
 * [Source: Story 57.4 - Task 2.2, 5.4]
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { PendingToolsIndicator } from '../PendingToolsIndicator';
import { ScrollProvider, type ScrollContextValue } from '../../contexts/ScrollContext';
import { useChatStore, type StreamingSegment } from '../../stores/chatStore';

const pendingTool = (id: string): StreamingSegment => ({
  type: 'tool',
  toolCall: { id, name: 'Bash', input: { command: 'sleep 1' }, startedAt: Date.now() },
  status: 'pending',
} as StreamingSegment);

describe('PendingToolsIndicator', () => {
  beforeEach(() => {
    useChatStore.setState({ streamingSegments: [] });
  });

  it('reads the streaming segments from the store when none are passed (the page no longer subscribes to chunks)', () => {
    render(<PendingToolsIndicator />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    act(() => { useChatStore.setState({ streamingSegments: [pendingTool('t-1')] }); });
    expect(screen.getByRole('button')).toBeInTheDocument();
  });

  it('jumps through the scroll API and highlights the card it resolved', async () => {
    const wrapper = document.createElement('div');
    const card = document.createElement('div');
    card.setAttribute('data-tool-card', '');
    wrapper.appendChild(card);
    const scrollToElement = vi.fn(async () => wrapper);
    const ctx: ScrollContextValue = { scrollToElement, scrollToBottom: vi.fn(), adjustScrollBy: vi.fn() };
    render(
      <ScrollProvider value={ctx}>
        <PendingToolsIndicator segments={[pendingTool('t-2')]} />
      </ScrollProvider>,
    );

    fireEvent.click(screen.getByRole('button'));

    expect(scrollToElement).toHaveBeenCalledWith('tool-t-2', { block: 'center', smooth: true });
    await waitFor(() => expect(card).toHaveClass('scroll-highlight'));
  });

  it('highlights nothing when the target is not found', async () => {
    const scrollToElement = vi.fn(async () => null);
    const ctx: ScrollContextValue = { scrollToElement, scrollToBottom: vi.fn(), adjustScrollBy: vi.fn() };
    render(
      <ScrollProvider value={ctx}>
        <PendingToolsIndicator segments={[pendingTool('t-3')]} />
      </ScrollProvider>,
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(scrollToElement).toHaveBeenCalled());
    expect(document.querySelector('.scroll-highlight')).toBeNull();
  });
});
