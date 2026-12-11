/**
 * Unmount right after a snapshot replay, against a real, opened xterm — RU-12.2 v2 verify22 #41.
 *
 * xterm's reset() leaves a scroll-area sync for the next animation frame, and that sync
 * reads the renderer's dimensions. The replay path resets in write-queue order and then
 * draws the snapshot, so leaving the screen within that frame used to dispose the terminal
 * first and the frame then threw `Cannot read properties of undefined (reading
 * 'dimensions')` on the disposed terminal. Disposal now waits for the work xterm has
 * deferred. The other emulator tests mock xterm (no queue, no deferred frames), so this one
 * keeps the real terminal and runs animation frames by hand.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { Terminal as XTerm } from '@xterm/xterm';

const terminals = vi.hoisted(() => [] as XTerm[]);

vi.mock('@xterm/xterm', async (importOriginal) => {
  const real = await importOriginal<typeof import('@xterm/xterm')>();
  class TrackedTerminal extends real.Terminal {
    constructor(options?: ConstructorParameters<typeof real.Terminal>[0]) {
      super(options);
      terminals.push(this);
    }
  }
  return { ...real, Terminal: TrackedTerminal };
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

/** Animation frames run only when the test says so. */
let frames: Array<{ id: number; cb: FrameRequestCallback }> = [];
let nextFrameId = 1;
function runFrames(): unknown[] {
  const errors: unknown[] = [];
  const batch = frames;
  frames = [];
  for (const { cb } of batch) {
    try {
      cb(performance.now());
    } catch (err) {
      errors.push(err);
    }
  }
  return errors;
}

/** Lets xterm's write queue (a 0ms timer) drain. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 20));

const SNAPSHOT = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\r\n');

function mountWithFeed() {
  useTerminalStore.setState({
    terminals: new Map([['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' as const }]]),
    activeTerminalId: 'term-1',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
  const feed = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];
  const view = render(<TerminalEmulator terminalId="term-1" />);
  return { feed, unmount: view.unmount, term: terminals[terminals.length - 1] };
}

describe('disposing after a snapshot replay (RU-12.2 v2 verify22 #41)', () => {
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames = frames.filter((f) => f.id !== id);
    });
  });

  afterEach(async () => {
    cleanup();
    await drain();
    runFrames();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    mockSocket.on.mockClear();
    mockSocket.emit.mockClear();
  });

  it('leaving within the frame after the replay was drawn throws nothing', async () => {
    const { feed, unmount } = mountWithFeed();
    feed({ terminalId: 'term-1', data: SNAPSHOT });
    await drain();
    expect(runFrames()).toEqual([]);

    // The replay is handled (reset → its frame booked, snapshot drawn), then the screen goes.
    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    await drain();
    unmount();
    await drain();

    expect(runFrames()).toEqual([]);
    expect(runFrames()).toEqual([]);
  });

  it('leaving while the replay is still queued throws nothing', async () => {
    const { feed, unmount } = mountWithFeed();
    feed({ terminalId: 'term-1', data: SNAPSHOT });
    await drain();
    expect(runFrames()).toEqual([]);

    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    unmount();
    // A frame may come before the write queue runs.
    expect(runFrames()).toEqual([]);
    await drain();

    expect(runFrames()).toEqual([]);
    expect(runFrames()).toEqual([]);
  });

  it('still disposes the terminal once the deferred work has run', async () => {
    const { feed, unmount, term } = mountWithFeed();
    const dispose = vi.spyOn(term, 'dispose');
    feed({ terminalId: 'term-1', data: SNAPSHOT, replay: true });
    await drain();
    unmount();
    await drain();
    runFrames();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('reports still-queued output drawn once, not again when the queue later runs', async () => {
    const { feed, unmount } = mountWithFeed();
    const acks = () => mockSocket.emit.mock.calls.filter((c) => c[0] === 'terminal:ack').map((c) => c[1]);

    feed({ terminalId: 'term-1', data: 'queued' });
    unmount();
    expect(acks()).toEqual([{ terminalId: 'term-1', bytes: 'queued'.length }]);

    await drain();
    runFrames();
    expect(acks()).toEqual([{ terminalId: 'term-1', bytes: 'queued'.length }]);
  });
});
