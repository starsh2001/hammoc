/**
 * QuickTerminal Component Tests (Content-only, post-refactor)
 * [Source: Story 17.4 - Task 4, Story 19.1 - Task 9.3]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { QuickTerminal } from '../QuickTerminal';
import type { UseTerminalReturn } from '../../../hooks/useTerminal';
import type { TerminalSession } from '../../../stores/terminalStore';

// Mock useTerminal hook
const mockCreate = vi.fn();
const mockClose = vi.fn();
const mockCloseById = vi.fn();
const mockSwitchTerminal = vi.fn();
const mockListTerminals = vi.fn();

let mockUseTerminalReturn: UseTerminalReturn;

vi.mock('../../../hooks/useTerminal', () => ({
  useTerminal: () => mockUseTerminalReturn,
}));

// Screen-size probe (RU-12.2 v2 verify20 #39) — measured on a real layout only
const mockMeasureTerminalSize = vi.fn((_area: HTMLElement, _fontSize: number) => ({ cols: 37, rows: 19 }));
vi.mock('../terminalSize', () => ({
  measureTerminalSize: (area: HTMLElement, fontSize: number) => mockMeasureTerminalSize(area, fontSize),
}));

// Mock TerminalEmulator component (xterm.js dependency avoidance)
vi.mock('../TerminalEmulator', () => ({
  TerminalEmulator: ({ terminalId }: { terminalId: string }) => (
    <div data-testid={`terminal-emulator-${terminalId}`}>TerminalEmulator:{terminalId}</div>
  ),
}));

function makeSession(
  id: string,
  shell = '/bin/bash',
  status: TerminalSession['status'] = 'connected'
): TerminalSession {
  return { terminalId: id, shell, status };
}

function makeTerminals(...sessions: TerminalSession[]): Map<string, TerminalSession> {
  return new Map(sessions.map((s) => [s.terminalId, s]));
}

const defaultProps = {
  projectSlug: 'test-project',
};

describe('QuickTerminal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseTerminalReturn = {
      terminalId: 'term-1',
      isConnected: true,
      shell: '/bin/bash',
      status: 'connected',
      terminals: makeTerminals(makeSession('term-1')),
      terminalAccess: { allowed: true, enabled: true },
      create: mockCreate,
      close: mockClose,
      closeById: mockCloseById,
      switchTerminal: mockSwitchTerminal,
      listTerminals: mockListTerminals,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('renders terminal emulator when terminalId exists', () => {
    const { getByTestId } = render(<QuickTerminal {...defaultProps} />);
    expect(getByTestId('terminal-emulator-term-1')).toBeDefined();
  });

  it('shows empty state when no terminals exist (no auto-create)', () => {
    mockUseTerminalReturn = {
      ...mockUseTerminalReturn,
      terminalId: null,
      isConnected: false,
      shell: null,
      status: null,
      terminals: new Map(),
    };
    const { container } = render(<QuickTerminal {...defaultProps} />);
    expect(container.textContent).toContain('활성 터미널이 없습니다');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('does not call create when terminals already exist', () => {
    render(<QuickTerminal {...defaultProps} />);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('does not call close or closeById on unmount', () => {
    const { unmount } = render(<QuickTerminal {...defaultProps} />);
    unmount();
    expect(mockClose).not.toHaveBeenCalled();
    expect(mockCloseById).not.toHaveBeenCalled();
  });

  it('shows empty state with create button when no terminalId', () => {
    mockUseTerminalReturn = {
      ...mockUseTerminalReturn,
      terminalId: null,
      terminals: new Map(),
    };
    const { container } = render(<QuickTerminal {...defaultProps} />);
    expect(container.textContent).toContain('활성 터미널이 없습니다');
    expect(container.textContent).toContain('새 터미널');
  });

  // Story 17.5: Terminal security tests

  it('shows disabled warning when terminalAccess.enabled is false', () => {
    mockUseTerminalReturn = {
      ...mockUseTerminalReturn,
      terminalAccess: { allowed: false, enabled: false },
    };
    const { container } = render(<QuickTerminal {...defaultProps} />);
    expect(container.textContent).toContain('터미널 기능이 비활성화되어 있습니다');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('shows access denied warning when terminalAccess.allowed is false', () => {
    mockUseTerminalReturn = {
      ...mockUseTerminalReturn,
      terminalAccess: { allowed: false, enabled: true },
    };
    const { container } = render(<QuickTerminal {...defaultProps} />);
    expect(container.textContent).toContain('보안상 로컬 네트워크 외부에서는 터미널을 이용할 수 없습니다');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('does not show warning when terminalAccess.allowed is true', () => {
    const { container } = render(<QuickTerminal {...defaultProps} />);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // RU-12.2 #40: blocked terminal renders only the warning (like the project terminal tab)
  it.each([
    { allowed: false, enabled: false },
    { allowed: false, enabled: true },
  ])('renders no font controls, new-terminal button or session tabs when blocked (%o)', (access) => {
    mockUseTerminalReturn = { ...mockUseTerminalReturn, terminalAccess: access };
    const { container, queryByTestId } = render(<QuickTerminal {...defaultProps} />);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(queryByTestId('terminal-emulator-term-1')).toBeNull();
  });

  it('keeps font controls, new-terminal button and session tabs when allowed', () => {
    const { container, getByTestId } = render(<QuickTerminal {...defaultProps} />);
    // font −, reset, +, new terminal, and the session tab's close button
    expect(container.querySelectorAll('button').length).toBeGreaterThanOrEqual(5);
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    expect(getByTestId('terminal-emulator-term-1')).toBeDefined();
  });

  // RU-12.2 v2 verify20 #39: the shell is created at the size of the screen that shows it
  it('creates the terminal with the size measured on its terminal area', () => {
    const { getByLabelText } = render(<QuickTerminal {...defaultProps} />);
    getByLabelText('새 터미널').click();
    expect(mockMeasureTerminalSize).toHaveBeenCalledWith(expect.any(HTMLElement), 14);
    expect(mockCreate).toHaveBeenCalledWith({ cols: 37, rows: 19 });
  });

  it('creates the first terminal (empty state) with the measured size too', () => {
    mockUseTerminalReturn = { ...mockUseTerminalReturn, terminalId: null, terminals: new Map() };
    const { getByText } = render(<QuickTerminal {...defaultProps} />);
    getByText('새 터미널').click();
    expect(mockCreate).toHaveBeenCalledWith({ cols: 37, rows: 19 });
  });
});
