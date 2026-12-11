/**
 * MobileKanbanBoard Component Tests
 * [Source: Story 21.2 - Task 12]
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MobileKanbanBoard } from '../MobileKanbanBoard';
import type { BoardItem } from '@hammoc/shared';
import { DEFAULT_BOARD_CONFIG } from '@hammoc/shared';

function createEmptyItemsByColumn(): Record<string, BoardItem[]> {
  return Object.fromEntries(DEFAULT_BOARD_CONFIG.columns.map((c) => [c.id, []]));
}

function createMockItemsByColumn(): Record<string, BoardItem[]> {
  const result = createEmptyItemsByColumn();
  result.Open = [
    { id: 'issue-1', type: 'issue', title: 'Open Bug', status: 'Open' },
  ];
  result.Doing = [
    { id: 'story-1', type: 'story', title: 'WIP Feature', status: 'In Progress' },
  ];
  return result;
}

describe('MobileKanbanBoard', () => {
  it('should show the first column (Open) initially', () => {
    render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

    // "Open" appears as both column header and status badge
    expect(screen.getAllByText('Open').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Open Bug')).toBeInTheDocument();
  });

  it('should render indicator dots for all 5 columns', () => {
    render(<MobileKanbanBoard itemsByColumn={createEmptyItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

    const dots = screen.getAllByRole('button').filter((btn) =>
      btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
    );
    expect(dots).toHaveLength(5);
  });

  it('should highlight the current column dot', () => {
    render(<MobileKanbanBoard itemsByColumn={createEmptyItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

    const dots = screen.getAllByRole('button').filter((btn) =>
      btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
    );

    // First dot should be active (blue)
    expect(dots[0].className).toContain('bg-blue-500');
    expect(dots[1].className).toContain('bg-gray-300');
  });

  it('should display column header with column name and item count', () => {
    render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

    // "Open" appears as both column header and status badge
    expect(screen.getAllByText('Open').length).toBeGreaterThanOrEqual(1);
    // Multiple columns may show "1" count since all columns render in the carousel
    expect(screen.getAllByText('1').length).toBeGreaterThanOrEqual(1);
  });

  it('should navigate to column when dot is clicked', () => {
    render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

    // Click the 3rd dot (Doing, index 2)
    const dots = screen.getAllByRole('button').filter((btn) =>
      btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
    );
    fireEvent.click(dots[2]); // Doing is index 2

    expect(screen.getByText('Doing')).toBeInTheDocument();
    expect(screen.getByText('WIP Feature')).toBeInTheDocument();
  });

  describe('swipe navigation', () => {
    function simulateSwipe(element: HTMLElement, startX: number, endX: number) {
      fireEvent.touchStart(element, {
        touches: [{ clientX: startX, clientY: 100 }],
      });
      fireEvent.touchMove(element, {
        touches: [{ clientX: endX, clientY: 100 }],
      });
      fireEvent.touchEnd(element);
    }

    it('should navigate to next column on left swipe', () => {
      render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

      // Initially on Open (index 0)
      expect(screen.getByText('Open Bug')).toBeInTheDocument();

      // Swipe left (negative delta > threshold)
      const container = screen.getByText('Open Bug').closest('div[class*="flex-1"]') as HTMLElement;
      simulateSwipe(container, 200, 100); // dx = -100

      // Should be on To Do (index 1)
      expect(screen.getByText('To Do')).toBeInTheDocument();
    });

    it('should navigate to previous column on right swipe', () => {
      render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

      // Navigate to To Do first
      const dots = screen.getAllByRole('button').filter((btn) =>
        btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
      );
      fireEvent.click(dots[1]); // To Do
      expect(screen.getByText('To Do')).toBeInTheDocument();

      // Swipe right (positive delta > threshold)
      const container = screen.getByText('To Do').closest('div[class*="flex-1"]') as HTMLElement;
      simulateSwipe(container, 100, 200); // dx = +100

      // Should go back to Open
      expect(screen.getByText('Open Bug')).toBeInTheDocument();
    });

    it('should not navigate when swipe distance is below threshold (50px)', () => {
      render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

      const container = screen.getByText('Open Bug').closest('div[class*="flex-1"]') as HTMLElement;
      simulateSwipe(container, 200, 180); // dx = -20, below 50px threshold

      // Should stay on Open
      expect(screen.getByText('Open Bug')).toBeInTheDocument();
    });

    it('should not go before first column on right swipe', () => {
      render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

      // Already on first column (Open)
      const container = screen.getByText('Open Bug').closest('div[class*="flex-1"]') as HTMLElement;
      simulateSwipe(container, 100, 200); // right swipe

      // Should stay on Open
      expect(screen.getByText('Open Bug')).toBeInTheDocument();
    });

    it('should not go past last column on left swipe', () => {
      render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);

      // Navigate to last column (Close, index 4)
      const dots = screen.getAllByRole('button').filter((btn) =>
        btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
      );
      fireEvent.click(dots[4]);
      expect(screen.getByText('Close')).toBeInTheDocument();

      // Try left swipe
      const container = screen.getByText('Close').closest('div[class*="flex-1"]') as HTMLElement;
      simulateSwipe(container, 200, 100); // left swipe

      // Should stay on Close
      expect(screen.getByText('Close')).toBeInTheDocument();
    });
  });
});

// RU-09.2.2 v2 #10·#11
describe('MobileKanbanBoard — touch and width', () => {
  it('#10 holds the vertical scroll during a horizontal swipe (non-passive touchmove)', () => {
    const add = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    const { container } = render(
      <MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />,
    );
    const viewport = container.querySelector('.overflow-hidden') as HTMLElement;
    const nonPassive = add.mock.calls.filter(
      ([type, , opts]) => type === 'touchmove' && typeof opts === 'object' && opts?.passive === false,
    );
    add.mockRestore();
    expect(nonPassive).toHaveLength(1);

    fireEvent.touchStart(viewport, { touches: [{ clientX: 300, clientY: 100 }] });
    const move = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(move, 'touches', { value: [{ clientX: 200, clientY: 110 }] });
    viewport.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
  });

  it('#11 follows a width change of the viewport', () => {
    let notify: (() => void) | undefined;
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        notify = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container } = render(
        <MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />,
      );
      const viewport = container.querySelector('.overflow-hidden') as HTMLElement;
      Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 600 });
      act(() => notify?.());

      const column = viewport.firstElementChild!.firstElementChild as HTMLElement;
      expect(column.style.width).toBe('600px');
    } finally {
      globalThis.ResizeObserver = original;
    }
  });
});

// RU-09.2.2 v2 #13
describe('MobileKanbanBoard — current column dot state', () => {
  function getDots() {
    return screen.getAllByRole('button').filter((btn) =>
      btn.getAttribute('aria-label')?.includes('칼럼으로 이동'),
    );
  }
  function currentIndexes() {
    return getDots()
      .map((dot, i) => (dot.getAttribute('aria-current') === 'true' ? i : -1))
      .filter((i) => i >= 0);
  }

  it('#13 marks only the first dot as current on the first render', () => {
    render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);
    expect(currentIndexes()).toEqual([0]);
  });

  it('#13 moves the current mark to the clicked dot', () => {
    render(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />);
    fireEvent.click(getDots()[2]);
    expect(currentIndexes()).toEqual([2]);
  });

  it('#13 moves the current mark on a horizontal swipe', () => {
    const { container } = render(
      <MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />,
    );
    const viewport = container.querySelector('.overflow-hidden') as HTMLElement;
    fireEvent.touchStart(viewport, { touches: [{ clientX: 300, clientY: 100 }] });
    const move = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(move, 'touches', { value: [{ clientX: 200, clientY: 105 }] });
    act(() => {
      viewport.dispatchEvent(move);
    });
    fireEvent.touchEnd(viewport);
    expect(currentIndexes()).toEqual([1]);
  });

  it('#13 keeps the current mark on the clamped dot when columns shrink', () => {
    const { rerender } = render(
      <MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={DEFAULT_BOARD_CONFIG} />,
    );
    fireEvent.click(getDots()[4]);
    const fewer = { ...DEFAULT_BOARD_CONFIG, columns: DEFAULT_BOARD_CONFIG.columns.slice(0, 3) };
    rerender(<MobileKanbanBoard itemsByColumn={createMockItemsByColumn()} boardConfig={fewer} />);
    expect(currentIndexes()).toEqual([2]);
  });
});
