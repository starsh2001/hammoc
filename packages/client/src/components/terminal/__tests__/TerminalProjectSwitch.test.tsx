/**
 * Terminal screens across a project switch — RU-12.2 v2 verify16 #34. Real hook and store:
 * the store still holds project A's terminals when project B's quick terminal or terminal
 * tab first renders. Neither may mount an emulator for A's terminal (it would be disposed
 * at once, leaving xterm's deferred refresh to throw) nor ask the server to reattach it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { useTerminalStore } from '../../../stores/terminalStore';
import { QuickTerminal } from '../QuickTerminal';
import { TerminalTab } from '../TerminalTab';

const mockSocket = { emit: vi.fn(), on: vi.fn(), off: vi.fn(), connected: true };
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const mounted: string[] = [];
vi.mock('../TerminalEmulator', () => ({
  TerminalEmulator: ({ terminalId }: { terminalId: string }) => {
    mounted.push(terminalId);
    return <div data-testid={`emulator-${terminalId}`} />;
  },
}));

describe('terminal screens on a project switch (RU-12.2 v2 verify16 #34)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mounted.length = 0;
    useTerminalStore.setState({
      terminals: new Map([['term-a', { terminalId: 'term-a', shell: '/bin/bash', status: 'connected' }]]),
      activeTerminalId: 'term-a',
      currentProjectSlug: 'project-a',
      terminalAccess: { enabled: true, allowed: true },
    });
  });

  afterEach(() => cleanup());

  it.each([
    ['quick terminal', () => <QuickTerminal projectSlug="project-b" />],
    ['terminal tab', () => <TerminalTab projectSlug="project-b" />],
  ])("the %s never renders the previous project's terminal", (_name, screen) => {
    render(screen());

    expect(mounted).not.toContain('term-a');
    expect(mockSocket.emit).not.toHaveBeenCalledWith('terminal:create', expect.objectContaining({ terminalId: 'term-a' }));
    expect(mockSocket.emit).toHaveBeenCalledWith('terminal:list', { projectSlug: 'project-b' });
    expect(useTerminalStore.getState().terminals.size).toBe(0);
  });
});
