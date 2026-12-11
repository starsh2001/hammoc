/**
 * CommandPalette Component Tests
 * [Source: Story 5.1 - Task 3]
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { CommandPalette, filterCommands } from '../CommandPalette';
import type { SlashCommand } from '@hammoc/shared';

const mockCommands: SlashCommand[] = [
  {
    command: '/BMad:agents:pm',
    name: 'PM (Product Manager)',
    description: 'Product Manager',
    category: 'agent',
    icon: '\uD83D\uDCCB',
  },
  {
    command: '/BMad:agents:sm',
    name: 'SM (Scrum Master)',
    description: 'Scrum Master',
    category: 'agent',
    icon: '\uD83C\uDFC3',
  },
  {
    command: '/BMad:tasks:create-doc',
    name: 'create-doc',
    description: 'Create document task',
    category: 'task',
  },
  {
    command: '/BMad:tasks:review-story',
    name: 'review-story',
    description: 'Review story task',
    category: 'task',
  },
];

const defaultProps = {
  commands: mockCommands,
  filter: '',
  selectedIndex: 0,
  onSelect: vi.fn(),
  onClose: vi.fn(),
};

describe('CommandPalette', () => {
  describe('rendering', () => {
    it('should render commands grouped by category', () => {
      render(<CommandPalette {...defaultProps} />);

      expect(screen.getByText('에이전트')).toBeInTheDocument();
      expect(screen.getByText('태스크')).toBeInTheDocument();
      expect(screen.getByText('/BMad:agents:pm')).toBeInTheDocument();
      expect(screen.getByText('/BMad:tasks:create-doc')).toBeInTheDocument();
    });

    it('should display command descriptions', () => {
      render(<CommandPalette {...defaultProps} />);

      expect(screen.getByText('Product Manager')).toBeInTheDocument();
      expect(screen.getByText('Create document task')).toBeInTheDocument();
    });

    it('should display command icons for agents', () => {
      render(<CommandPalette {...defaultProps} />);

      expect(screen.getByText('\uD83D\uDCCB')).toBeInTheDocument();
      expect(screen.getByText('\uD83C\uDFC3')).toBeInTheDocument();
    });

    it('should show empty result message when no commands match', () => {
      render(<CommandPalette {...defaultProps} filter="nonexistent" />);

      expect(screen.getByText('일치하는 커맨드가 없습니다')).toBeInTheDocument();
    });
  });

  describe('filtering', () => {
    it('should filter by partial match', () => {
      render(<CommandPalette {...defaultProps} filter="pm" />);

      expect(screen.getByText('/BMad:agents:pm')).toBeInTheDocument();
      expect(screen.queryByText('/BMad:agents:sm')).not.toBeInTheDocument();
    });

    it('should filter case-insensitively', () => {
      render(<CommandPalette {...defaultProps} filter="PM" />);

      expect(screen.getByText('/BMad:agents:pm')).toBeInTheDocument();
    });

    it('should match against name field', () => {
      render(<CommandPalette {...defaultProps} filter="Product" />);

      expect(screen.getByText('/BMad:agents:pm')).toBeInTheDocument();
    });

    it('should match against last segment of command', () => {
      render(<CommandPalette {...defaultProps} filter="create-doc" />);

      expect(screen.getByText('/BMad:tasks:create-doc')).toBeInTheDocument();
      expect(screen.queryByText('/BMad:tasks:review-story')).not.toBeInTheDocument();
    });
  });

  describe('selection', () => {
    it('should highlight selected item', () => {
      render(<CommandPalette {...defaultProps} selectedIndex={0} />);

      const options = screen.getAllByRole('option');
      expect(options[0]).toHaveAttribute('aria-selected', 'true');
      expect(options[1]).toHaveAttribute('aria-selected', 'false');
    });

    it('should call onSelect when item is clicked', () => {
      const onSelect = vi.fn();
      render(<CommandPalette {...defaultProps} onSelect={onSelect} />);

      fireEvent.click(screen.getByText('/BMad:agents:pm'));

      expect(onSelect).toHaveBeenCalledWith(mockCommands[0]);
    });
  });

  describe('ARIA attributes', () => {
    it('should have role="listbox" on container', () => {
      render(<CommandPalette {...defaultProps} />);

      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    it('should have role="option" on each command item', () => {
      render(<CommandPalette {...defaultProps} />);

      const options = screen.getAllByRole('option');
      expect(options).toHaveLength(4);
    });

    it('should mark selected option with aria-selected="true"', () => {
      render(<CommandPalette {...defaultProps} selectedIndex={2} />);

      const options = screen.getAllByRole('option');
      expect(options[2]).toHaveAttribute('aria-selected', 'true');
    });

    it('should have aria-label on listbox', () => {
      render(<CommandPalette {...defaultProps} />);

      expect(screen.getByRole('listbox')).toHaveAttribute('aria-label', '슬래시 커맨드 목록');
    });
  });

  describe('favorites (Story 9.5)', () => {
    const _favoritesProps = {
      isFavorite: vi.fn().mockReturnValue(false),
      onToggleFavorite: vi.fn(),
    };

    it('TC1: should not render star buttons when isFavorite/onToggleFavorite props are absent', () => {
      render(<CommandPalette {...defaultProps} />);

      const buttons = screen.queryAllByRole('button');
      expect(buttons).toHaveLength(0);
    });

    it('TC2: should render outline star for non-favorited commands', () => {
      const isFavorite = vi.fn().mockReturnValue(false);
      render(<CommandPalette {...defaultProps} isFavorite={isFavorite} onToggleFavorite={vi.fn()} />);

      const buttons = screen.getAllByRole('button');
      expect(buttons).toHaveLength(4);
      // All stars should not have fill class
      buttons.forEach((btn) => {
        const svg = btn.querySelector('svg');
        expect(svg).not.toHaveClass('fill-yellow-400');
      });
    });

    it('TC3: should render filled star for favorited commands', () => {
      const isFavorite = vi.fn().mockImplementation((cmd: string) => cmd === '/BMad:agents:pm');
      render(<CommandPalette {...defaultProps} isFavorite={isFavorite} onToggleFavorite={vi.fn()} />);

      const buttons = screen.getAllByRole('button');
      // First button (pm) should be filled
      const pmSvg = buttons[0].querySelector('svg');
      expect(pmSvg).toHaveClass('fill-yellow-400');
      // Second button (sm) should be outline
      const smSvg = buttons[1].querySelector('svg');
      expect(smSvg).not.toHaveClass('fill-yellow-400');
    });

    it('TC4: should call onToggleFavorite with command string when star is clicked', () => {
      const onToggleFavorite = vi.fn();
      render(<CommandPalette {...defaultProps} isFavorite={vi.fn().mockReturnValue(false)} onToggleFavorite={onToggleFavorite} />);

      const buttons = screen.getAllByRole('button');
      fireEvent.click(buttons[0]);

      expect(onToggleFavorite).toHaveBeenCalledWith('/BMad:agents:pm');
    });

    it('TC5: should not call onSelect when star button is clicked (stopPropagation)', () => {
      const onSelect = vi.fn();
      const onToggleFavorite = vi.fn();
      render(
        <CommandPalette
          {...defaultProps}
          onSelect={onSelect}
          isFavorite={vi.fn().mockReturnValue(false)}
          onToggleFavorite={onToggleFavorite}
        />
      );

      const buttons = screen.getAllByRole('button');
      fireEvent.click(buttons[0]);

      expect(onToggleFavorite).toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('TC6: should render star buttons for agent commands', () => {
      const agentOnlyCommands = mockCommands.filter((c) => c.category === 'agent');
      render(
        <CommandPalette
          {...defaultProps}
          commands={agentOnlyCommands}
          isFavorite={vi.fn().mockReturnValue(false)}
          onToggleFavorite={vi.fn()}
        />
      );

      const buttons = screen.getAllByRole('button');
      expect(buttons).toHaveLength(2);
    });

    it('TC7: should have appropriate aria-label on star buttons', () => {
      const isFavorite = vi.fn().mockImplementation((cmd: string) => cmd === '/BMad:agents:pm');
      render(<CommandPalette {...defaultProps} isFavorite={isFavorite} onToggleFavorite={vi.fn()} />);

      expect(screen.getByLabelText('즐겨찾기 제거')).toBeInTheDocument();
      expect(screen.getAllByLabelText('즐겨찾기 추가')).toHaveLength(3);
    });
  });

  describe('BS-19 rendering', () => {
    const engineCommands: SlashCommand[] = [
      { command: '/security-review', name: 'security-review', description: 'Audit the branch', category: 'builtin', argumentHint: '[scope]' },
      { command: '/simplify', name: 'simplify', description: 'Tidy the diff', category: 'builtin', argumentHint: '' },
    ];

    it('renders the argument hint only when it has content', () => {
      // The engine types this field as a REQUIRED string, so most commands arrive
      // carrying "" — rendering on presence would leave a blank gap on most rows.
      render(<CommandPalette {...defaultProps} commands={engineCommands} />);
      expect(screen.getByText('[scope]')).toBeInTheDocument();
      expect(screen.getByText('/simplify').textContent).toBe('/simplify');
    });

    it('gives the built-in group a translated label distinct from the slash-command group', () => {
      render(
        <CommandPalette
          {...defaultProps}
          commands={[
            ...engineCommands,
            { command: '/my-project-cmd', name: 'my-project-cmd', category: 'command', scope: 'project' },
          ]}
        />,
      );
      // Not the hardcoded English fallback the group used to land on when it held a
      // single entry — it now holds ~50.
      expect(screen.queryByText('Commands')).not.toBeInTheDocument();
      expect(screen.getByText('내장 명령')).toBeInTheDocument();
      // Distinct from the neighbouring `.claude/commands` group: identical label
      // strings are the group key, so they would silently merge into one group.
      expect(screen.getByText('슬래시 커맨드')).toBeInTheDocument();
    });

    it('translates every one of the five category labels (RU-03.3 v2 #39)', () => {
      // Only builtin/command used to go through i18n; the skill/agent/task headers
      // were hardcoded English, so a Korean UI showed "Skills" above "슬래시 커맨드".
      render(
        <CommandPalette
          {...defaultProps}
          commands={[
            { command: '/my-skill', name: 'my-skill', category: 'skill' },
            ...mockCommands,
            { command: '/my-project-cmd', name: 'my-project-cmd', category: 'command', scope: 'project' },
            { command: '/clear', name: 'clear', category: 'builtin' },
          ]}
        />,
      );
      const labels = screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'));
      expect(labels).toEqual(['스킬', '에이전트', '태스크', '슬래시 커맨드', '내장 명령']);
      for (const english of ['Skills', 'Agents', 'Tasks', 'Commands']) {
        expect(screen.queryByText(english)).not.toBeInTheDocument();
      }
    });
  });
});

describe('filterCommands', () => {
  it('should return all commands when query is empty', () => {
    const result = filterCommands(mockCommands, '');
    expect(result).toHaveLength(4);
  });

  it('should filter by partial command match', () => {
    const result = filterCommands(mockCommands, 'pm');
    expect(result).toHaveLength(1);
    expect(result[0].command).toBe('/BMad:agents:pm');
  });

  it('should be case-insensitive', () => {
    const result = filterCommands(mockCommands, 'PM');
    expect(result).toHaveLength(1);
  });

  it('should match last segment', () => {
    const result = filterCommands(mockCommands, 'review');
    expect(result).toHaveLength(1);
    expect(result[0].command).toBe('/BMad:tasks:review-story');
  });

  /**
   * Story BS-19 — this function is shared by the palette (which SHOWS the list) and
   * the chat input (which owns keyboard selection). Everything the two must agree on
   * therefore has to live here, not in the palette's render.
   */
  describe('BS-19', () => {
    const withHidden: SlashCommand[] = [
      { command: '/compact', name: 'compact', description: 'Compact context', category: 'builtin', hiddenFromPalette: true },
      ...mockCommands,
    ];

    it('drops display-excluded commands even with an empty query', () => {
      // The empty query is the palette's most common state (`/` and nothing else),
      // and it is exactly where the built-in seed sits at index 0 — a filter applied
      // after the empty-query shortcut would show every hidden command there.
      expect(filterCommands(withHidden, '').map((c) => c.command)).not.toContain('/compact');
      expect(filterCommands(withHidden, 'comp').map((c) => c.command)).not.toContain('/compact');
    });

    it('finds a command by its aliases', () => {
      const aliased: SlashCommand[] = [
        { command: '/usage', name: 'usage', category: 'builtin', aliases: ['cost', 'stats'] },
      ];
      expect(filterCommands(aliased, 'cost')).toHaveLength(1);
      expect(filterCommands(aliased, 'stats')).toHaveLength(1);
    });

    it('returns commands in DISPLAY order so the two consumers number them alike', () => {
      // The engine roster interleaves categories — here a builtin sits between two
      // skills. The palette groups before numbering; the chat input numbers the flat
      // array. If this function did not already group, the row the user highlights
      // and the command Enter sends would be different commands.
      const interleaved: SlashCommand[] = [
        { command: '/skill-a', name: 'skill-a', category: 'skill' },
        { command: '/security-review', name: 'security-review', category: 'builtin' },
        { command: '/skill-b', name: 'skill-b', category: 'skill' },
      ];
      expect(filterCommands(interleaved, '').map((c) => c.command)).toEqual([
        '/skill-a',
        '/skill-b',
        '/security-review',
      ]);
    });
  });
});

