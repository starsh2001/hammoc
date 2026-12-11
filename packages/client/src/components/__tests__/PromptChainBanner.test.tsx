/**
 * PromptChainBanner Tests
 * [Source: Story 24.2 - Task 9.6]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { PromptChainBanner } from '../PromptChainBanner';
import type { PromptChainItem } from '@hammoc/shared';

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'chain.next') return 'Next:';
      if (key === 'chain.cancelAll') return 'Cancel all';
      if (key === 'chain.cancelAllTitle') return 'Cancel all prompts';
      if (key === 'chain.expandList') return 'Expand';
      if (key === 'chain.collapseList') return 'Collapse';
      if (key === 'chain.removePrompt') return `Remove #${opts?.index}`;
      if (key === 'chain.removeTitle') return 'Remove';
      if (key === 'chain.waitingAria') return `Waiting: ${opts?.prompt}`;
      if (key === 'chain.failedAria') return `Not sent: ${opts?.count}`;
      if (key === 'chain.failed') return 'Failed';
      if (key === 'chain.failedCount') return `${opts?.count} failed`;
      if (key === 'chain.retryCount') return `${opts?.count} retries`;
      if (key === 'chain.attachmentsOnly') return `${opts?.count} attachment(s)`;
      if (key === 'chain.attachmentCount') return `${opts?.count} attached`;
      if (key === 'chain.retry') return `Send again: ${opts?.prompt}`;
      if (key === 'chain.retryTitle') return 'Send again';
      if (key === 'chain.haltedItem') return 'Stopped: item failed';
      if (key === 'chain.haltedTurn') return 'Stopped: turn failed';
      if (key === 'chain.resume') return 'Continue';
      if (key === 'chain.resumeAria') return 'Continue the stopped chain';
      if (key === 'chain.retryFailed') return 'Send the failed item again';
      return key;
    },
  }),
}));

const makePendingItem = (content: string, id?: string): PromptChainItem => ({
  id: id ?? `chain-${content}`,
  content,
  status: 'pending',
  createdAt: Date.now(),
});

const makeSendingItem = (content: string, id?: string): PromptChainItem => ({
  id: id ?? `chain-${content}`,
  content,
  status: 'sending',
  createdAt: Date.now(),
});

describe('PromptChainBanner', () => {
  it('renders nothing when pendingPrompts is empty', () => {
    const { container } = render(
      <PromptChainBanner pendingPrompts={[]} onCancel={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when all items are sent status', () => {
    const sentItem: PromptChainItem = {
      id: 'chain-1',
      content: '/dev',
      status: 'sent',
      createdAt: Date.now(),
    };
    const { container } = render(
      <PromptChainBanner pendingPrompts={[sentItem]} onCancel={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders banner with single pending prompt', () => {
    const items = [makePendingItem('/dev')];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );

    expect(screen.getByTestId('prompt-chain-banner')).toBeInTheDocument();
    expect(screen.getByText('/dev')).toBeInTheDocument();
  });

  it('displays item.content for display text', () => {
    const items = [makePendingItem('/BMad:tasks:create-next-story')];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );

    // shortLabel returns the first line as-is
    expect(screen.getByText('/BMad:tasks:create-next-story')).toBeInTheDocument();
  });

  it('shows sending status with spinner', () => {
    const items = [makeSendingItem('/dev')];
    const { container } = render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );

    // Loader2 icon has animate-spin class when sending
    const spinner = container.querySelector('.animate-spin');
    expect(spinner).toBeInTheDocument();
  });

  it('shows +N count for multiple pending items', () => {
    const items = [
      makePendingItem('/dev'),
      makePendingItem('/test'),
      makePendingItem('/build'),
    ];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );

    expect(screen.getByText('+2')).toBeInTheDocument();
  });

  it('calls onCancel when cancel button is clicked', () => {
    const onCancel = vi.fn();
    const items = [makePendingItem('/dev')];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={onCancel} />
    );

    fireEvent.click(screen.getByTitle('Cancel all prompts'));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('calls onRemove with item id when remove button is clicked', () => {
    const onRemove = vi.fn();
    const items = [
      makePendingItem('/dev', 'id-1'),
      makePendingItem('/test', 'id-2'),
    ];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onRemove={onRemove} />
    );

    // Expand the list first
    fireEvent.click(screen.getByTitle('Expand'));

    // Click remove on second item
    const removeButtons = screen.getAllByTitle('Remove');
    fireEvent.click(removeButtons[1]);
    expect(onRemove).toHaveBeenCalledWith('id-2');
  });

  it('filters by pending and sending statuses for count display', () => {
    const items: PromptChainItem[] = [
      makeSendingItem('/dev', 'id-1'),
      makePendingItem('/test', 'id-2'),
      { id: 'id-3', content: '/build', status: 'sent', createdAt: Date.now() },
    ];
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );

    // Only 2 active items (sending + pending), so +1
    expect(screen.getByText('+1')).toBeInTheDocument();
  });

  it('caps the expanded list height with its own scroll (large user-configured chains)', () => {
    const items = Array.from({ length: 60 }, (_, i) => makePendingItem(`/p${i}`, `id-${i}`));
    render(
      <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
    );
    fireEvent.click(screen.getByTitle('Expand'));
    const list = screen.getAllByTestId('chain-item')[0].parentElement!;
    expect(list.className).toContain('max-h-[40vh]');
    expect(list.className).toContain('overflow-y-auto');
  });

  describe('drag-and-drop reorder', () => {
    it('renders chain-item testid for each active item when expanded', () => {
      const items = [
        makePendingItem('/a', 'id-a'),
        makePendingItem('/b', 'id-b'),
      ];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onReorder={vi.fn()} />
      );

      // Expand to render the list
      fireEvent.click(screen.getByTitle('Expand'));

      expect(screen.getAllByTestId('chain-item')).toHaveLength(2);
    });

    it('makes pending items draggable when onReorder is provided', () => {
      const items = [
        makePendingItem('/a', 'id-a'),
        makePendingItem('/b', 'id-b'),
      ];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onReorder={vi.fn()} />
      );
      fireEvent.click(screen.getByTitle('Expand'));

      const listItems = screen.getAllByTestId('chain-item');
      for (const li of listItems) {
        expect(li.getAttribute('draggable')).toBe('true');
      }
    });

    it('does not make sending items draggable', () => {
      const items = [
        makeSendingItem('/sending', 'id-s'),
        makePendingItem('/b', 'id-b'),
      ];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onReorder={vi.fn()} />
      );
      fireEvent.click(screen.getByTitle('Expand'));

      const listItems = screen.getAllByTestId('chain-item');
      expect(listItems[0].getAttribute('draggable')).toBe('false');
      expect(listItems[1].getAttribute('draggable')).toBe('true');
    });

    it('does not make items draggable when onReorder is not provided', () => {
      const items = [makePendingItem('/a', 'id-a'), makePendingItem('/b', 'id-b')];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} />
      );
      fireEvent.click(screen.getByTitle('Expand'));

      const listItems = screen.getAllByTestId('chain-item');
      for (const li of listItems) {
        expect(li.getAttribute('draggable')).toBe('false');
      }
    });

    it('calls onReorder with new id order when drop completes on a different item', () => {
      const onReorder = vi.fn();
      const items = [
        makePendingItem('/a', 'id-a'),
        makePendingItem('/b', 'id-b'),
        makePendingItem('/c', 'id-c'),
      ];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onReorder={onReorder} />
      );
      fireEvent.click(screen.getByTitle('Expand'));

      const listItems = screen.getAllByTestId('chain-item');
      // Drag id-a over id-c and drop
      fireEvent.dragStart(listItems[0]);
      fireEvent.dragEnter(listItems[2]);
      fireEvent.drop(listItems[2]);

      expect(onReorder).toHaveBeenCalledWith(['id-b', 'id-c', 'id-a']);
    });

    it('does not call onReorder when dropping onto the same item', () => {
      const onReorder = vi.fn();
      const items = [makePendingItem('/a', 'id-a'), makePendingItem('/b', 'id-b')];
      render(
        <PromptChainBanner pendingPrompts={items} onCancel={vi.fn()} onReorder={onReorder} />
      );
      fireEvent.click(screen.getByTitle('Expand'));

      const listItems = screen.getAllByTestId('chain-item');
      fireEvent.dragStart(listItems[0]);
      fireEvent.dragEnter(listItems[0]);
      fireEvent.drop(listItems[0]);

      expect(onReorder).not.toHaveBeenCalled();
    });
  });

  // RU-03.3 v2 #28: the server keeps failed items (disk + every chain:update) so a
  // person can see what was not sent; the banner used to filter them out and vanish.
  describe('failed items', () => {
    const makeFailedItem = (content: string, id?: string, retryCount?: number): PromptChainItem => ({
      id: id ?? `chain-${content}`,
      content,
      status: 'failed',
      createdAt: Date.now(),
      ...(retryCount !== undefined ? { retryCount } : {}),
    });

    it('stays visible with only a failed item and marks it as failed', () => {
      render(
        <PromptChainBanner pendingPrompts={[makeFailedItem('lost prompt', 'f1', 3)]} onCancel={vi.fn()} />
      );
      const banner = screen.getByTestId('prompt-chain-banner');
      expect(banner).toHaveAttribute('aria-label', 'Not sent: 1');
      expect(screen.getByText('Failed')).toBeInTheDocument();
      expect(screen.getByText('lost prompt')).toBeInTheDocument();
      expect(screen.queryByText('Next:')).not.toBeInTheDocument();
    });

    // RU-03.3 v2 #28 (send again): the failure record keeps the attachments server-side.
    it('a lone failed item has a send-again button that hands its id back', () => {
      const onRetry = vi.fn();
      render(
        <PromptChainBanner pendingPrompts={[makeFailedItem('lost prompt', 'f1', 3)]} onCancel={vi.fn()} onRetry={onRetry} />
      );
      fireEvent.click(screen.getByLabelText('Send again: lost prompt'));
      expect(onRetry).toHaveBeenCalledWith('f1');
    });

    it('expanded: each failed row has send again, waiting rows do not', () => {
      const onRetry = vi.fn();
      render(
        <PromptChainBanner
          pendingPrompts={[makeFailedItem('lost A', 'f1'), makePendingItem('/next', 'p1'), makeFailedItem('lost B', 'f2')]}
          onCancel={vi.fn()}
          onRetry={onRetry}
        />
      );
      fireEvent.click(screen.getByLabelText('Expand'));
      expect(screen.getAllByLabelText(/^Send again:/)).toHaveLength(2);
      fireEvent.click(screen.getByLabelText('Send again: lost B'));
      expect(onRetry).toHaveBeenCalledWith('f2');
    });

    it('cancel-all is reachable when only failures are left', () => {
      const onCancel = vi.fn();
      render(<PromptChainBanner pendingPrompts={[makeFailedItem('lost prompt')]} onCancel={onCancel} />);
      fireEvent.click(screen.getByLabelText('Cancel all'));
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('collapsed with a waiting item: the waiting item leads and the failure count shows', () => {
      render(
        <PromptChainBanner
          pendingPrompts={[makeFailedItem('lost prompt', 'f1'), makePendingItem('/next', 'p1')]}
          onCancel={vi.fn()}
        />
      );
      expect(screen.getByText('Next:')).toBeInTheDocument();
      expect(screen.getByText('/next')).toBeInTheDocument();
      expect(screen.getByText('+1')).toBeInTheDocument();
      expect(screen.getByTestId('chain-failed-count')).toHaveTextContent('1 failed');
    });

    it('expanded: lists waiting then failed items, failed ones not draggable, with retry count and remove', () => {
      const onRemove = vi.fn();
      render(
        <PromptChainBanner
          pendingPrompts={[makeFailedItem('lost prompt', 'f1', 3), makePendingItem('/next', 'p1')]}
          onCancel={vi.fn()}
          onRemove={onRemove}
          onReorder={vi.fn()}
        />
      );
      fireEvent.click(screen.getByLabelText('Expand'));
      const rows = screen.getAllByTestId('chain-item');
      expect(rows.map((r) => r.getAttribute('data-status'))).toEqual(['pending', 'failed']);
      expect(rows[0]).toHaveAttribute('draggable', 'true');
      expect(rows[1]).toHaveAttribute('draggable', 'false');
      expect(rows[1]).toHaveTextContent('Failed · 3 retries');
      fireEvent.click(screen.getByLabelText('Remove #2'));
      expect(onRemove).toHaveBeenCalledWith('f1');
    });
  });

  // RU-03.3 v2 #27: an item may be attachments with no text.
  describe('attachments', () => {
    it('labels an attachment-only item by its attachment count', () => {
      render(
        <PromptChainBanner pendingPrompts={[{ ...makePendingItem('', 'p1'), attachmentCount: 2 }]} onCancel={vi.fn()} />
      );
      expect(screen.getByText('2 attachment(s)')).toBeInTheDocument();
      expect(screen.getByTestId('prompt-chain-banner')).toHaveAttribute('aria-label', 'Waiting: 2 attachment(s)');
    });

    it('marks an item that carries attachments beside its text', () => {
      render(
        <PromptChainBanner pendingPrompts={[{ ...makePendingItem('look at this', 'p1'), attachmentCount: 1 }]} onCancel={vi.fn()} />
      );
      expect(screen.getByText('look at this')).toBeInTheDocument();
      expect(screen.getByTestId('chain-item-attachments')).toHaveAttribute('aria-label', '1 attached');
    });
  });

  // docs/code-review/RU-01.2.1.verify43.v2.md 신규-A (#53, owner answer Q48 ⓑ): a failure
  // stopped the chain — the row says so and carries "continue" and "send the failed item again".
  describe('a chain a failure stopped', () => {
    const failed: PromptChainItem = { id: 'f1', content: 'implement it', status: 'failed', createdAt: Date.now() };

    it('names the stop instead of "Next" and continues on the button', () => {
      const onResume = vi.fn();
      const onRetry = vi.fn();
      render(
        <PromptChainBanner pendingPrompts={[makePendingItem('commit it'), failed]} halt={{ cause: 'item', failedItemId: 'f1' }} onCancel={vi.fn()} onResume={onResume} onRetry={onRetry} />
      );
      expect(screen.getByTestId('chain-halted')).toHaveTextContent('Stopped: item failed');
      expect(screen.queryByText('Next:')).not.toBeInTheDocument();
      expect(screen.getByTestId('prompt-chain-banner')).toHaveAttribute('aria-label', 'Stopped: item failed');
      fireEvent.click(screen.getByLabelText('Continue the stopped chain'));
      expect(onResume).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByLabelText('Send the failed item again'));
      expect(onRetry).toHaveBeenCalledWith('f1');
    });

    it('a turn sent directly that failed: its own wording, and no send-again (nothing to send)', () => {
      render(
        <PromptChainBanner pendingPrompts={[makePendingItem('commit it')]} halt={{ cause: 'turn' }} onCancel={vi.fn()} onResume={vi.fn()} onRetry={vi.fn()} />
      );
      expect(screen.getByTestId('chain-halted')).toHaveTextContent('Stopped: turn failed');
      expect(screen.getByTestId('chain-resume')).toBeInTheDocument();
      expect(screen.queryByTestId('chain-halt-retry')).not.toBeInTheDocument();
      // The waiting item is still reachable — the row can open the list.
      fireEvent.click(screen.getByLabelText('Expand'));
      expect(screen.getByText('commit it')).toBeInTheDocument();
    });

    it('a stop with nothing waiting behind it is not drawn as a stop', () => {
      render(
        <PromptChainBanner pendingPrompts={[failed]} halt={{ cause: 'item', failedItemId: 'f1' }} onCancel={vi.fn()} onResume={vi.fn()} />
      );
      expect(screen.queryByTestId('chain-halted')).not.toBeInTheDocument();
      expect(screen.queryByTestId('chain-resume')).not.toBeInTheDocument();
    });
  });
});
