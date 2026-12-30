/**
 * Closed-item fold in the category view — kanban, mobile and list
 * [Source: Story BS-56 - Task 4]
 */

import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { BoardConfig, BoardItem } from '@hammoc/shared';
import { KanbanBoard } from '../KanbanBoard';
import { MobileKanbanBoard } from '../MobileKanbanBoard';
import { BoardListView } from '../BoardListView';

const config: BoardConfig = {
  columns: [
    { id: 'category:story', label: 'Stories', colorClass: 'bg-blue-500' },
    { id: 'category:bug', label: 'Bugs', colorClass: 'bg-red-500' },
  ],
  badgeToColumn: {},
};

const itemsByColumn: Record<string, BoardItem[]> = {
  'category:story': [{ id: 'story-1', type: 'story', title: 'Open story', status: 'In Progress' }],
  'category:bug': [],
};

const closedByColumn: Record<string, BoardItem[]> = {
  'category:story': [{ id: 'story-2', type: 'story', title: 'Done story', status: 'Done' }],
  'category:bug': [],
};

const views = [
  ['kanban', KanbanBoard],
  ['mobile', MobileKanbanBoard],
  ['list', BoardListView],
] as const;

describe.each(views)('closed fold — %s view', (_name, View) => {
  it('shows one folded row with the closed count, and opens it on click', () => {
    render(<View itemsByColumn={itemsByColumn} boardConfig={config} closedByColumn={closedByColumn} />);

    const toggle = screen.getByTestId('closed-fold-toggle-category:story');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('1');
    expect(screen.queryByText('Done story')).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Done story')).toBeInTheDocument();
  });

  it('shows no fold row for a column with nothing closed', () => {
    render(<View itemsByColumn={itemsByColumn} boardConfig={config} closedByColumn={closedByColumn} />);
    expect(screen.queryByTestId('closed-fold-category:bug')).not.toBeInTheDocument();
  });

  it('shows no fold at all in the status view (no closedByColumn)', () => {
    render(<View itemsByColumn={itemsByColumn} boardConfig={config} />);
    expect(screen.queryByTestId('closed-fold-toggle-category:story')).not.toBeInTheDocument();
  });
});
