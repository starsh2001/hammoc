/**
 * Snapshot replay against xterm's real write queue — RU-12.2 v2 verify16 #36.
 *
 * xterm parses `write()` later, from a queue, while `reset()` acts at once. The server's
 * snapshot already contains the output sent just before it, so if that output is still
 * queued when the snapshot is handled, an immediate reset leaves it to be drawn and the
 * snapshot draws it again — the prompt shows twice on first entry. The other emulator
 * tests mock xterm (no queue), so this one keeps the real terminal core and only stubs
 * what needs a real browser (`open`).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { Terminal as XTerm } from '@xterm/xterm';

const terminals = vi.hoisted(() => [] as XTerm[]);

vi.mock('@xterm/xterm', async (importOriginal) => {
  const real = await importOriginal<typeof import('@xterm/xterm')>();
  class QueueOnlyTerminal extends real.Terminal {
    constructor(options?: ConstructorParameters<typeof real.Terminal>[0]) {
      super(options);
      terminals.push(this);
    }
    // Rendering needs canvas and layout; the parser and write queue do not.
    override open(): void {}
  }
  return { ...real, Terminal: QueueOnlyTerminal };
});
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(() => ({ activate: vi.fn(), fit: vi.fn(), dispose: vi.fn() })),
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));
vi.mock('../../../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
const mockSocket = vi.hoisted(() => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn(), connected: true }));
vi.mock('../../../services/socket', () => ({ getSocket: () => mockSocket }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.stubGlobal(
  'ResizeObserver',
  vi.fn().mockImplementation(() => ({ observe: vi.fn(), disconnect: vi.fn(), unobserve: vi.fn() })),
);

import { TerminalEmulator } from '../TerminalEmulator';
import { useTerminalStore } from '../../../stores/terminalStore';

const PROMPT = 'root@box:/root/proj# ';
const SNAPSHOT = `Welcome\r\n${PROMPT}`;

/** Lets xterm's write queue (a 0ms timer) drain. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 20));

function screenLines(term: XTerm): string[] {
  const lines: string[] = [];
  const buffer = term.buffer.active;
  for (let i = 0; i < buffer.length; i++) {
    const text = (buffer.getLine(i)?.translateToString(true) ?? '').trimEnd();
    if (text) lines.push(text);
  }
  return lines;
}

function mountWithFeed() {
  useTerminalStore.setState({
    terminals: new Map([['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' as const }]]),
    activeTerminalId: 'term-1',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
  const feed = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];
  render(<TerminalEmulator terminalId="term-1" />);
  return { feed, term: terminals[terminals.length - 1] };
}

describe('snapshot replay with a real write queue (RU-12.2 v2 verify16 #36)', () => {
  afterEach(() => {
    cleanup();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    mockSocket.on.mockClear();
  });

  it('live output still queued when the snapshot lands is not drawn twice', async () => {
    const { feed, term } = mountWithFeed();

    feed({ terminalId: 'term-1', data: PROMPT });
    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    await drain();

    expect(screenLines(term)).toEqual(['Welcome', PROMPT.trimEnd()]);
  });

  it('two snapshots in a row leave one copy of the screen', async () => {
    const { feed, term } = mountWithFeed();

    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    await drain();

    expect(screenLines(term)).toEqual(['Welcome', PROMPT.trimEnd()]);
  });
});
