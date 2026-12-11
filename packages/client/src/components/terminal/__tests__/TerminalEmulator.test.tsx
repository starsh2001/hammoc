/**
 * TerminalEmulator Component Tests
 * Story 17.2: Terminal Emulator Component - Task 7.4
 *
 * xterm.js Terminal and FitAddon are mocked since jsdom doesn't support Canvas.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';
import { TerminalEmulator } from '../TerminalEmulator';

// Mock xterm.js
const mockTerminal = {
  open: vi.fn(),
  write: vi.fn(),
  reset: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
  // Touch text-selection & copy support (mobile long-press) registers these on mount.
  onSelectionChange: vi.fn(() => ({ dispose: vi.fn() })),
  onScroll: vi.fn(() => ({ dispose: vi.fn() })),
  getSelection: vi.fn(() => ''),
  hasSelection: vi.fn(() => false),
  clearSelection: vi.fn(),
  select: vi.fn(),
  selectAll: vi.fn(),
  buffer: { active: { viewportY: 0, getLine: vi.fn(() => null) } },
  dispose: vi.fn(),
  loadAddon: vi.fn(),
  focus: vi.fn(),
  attachCustomKeyEventHandler: vi.fn(),
  options: {} as Record<string, unknown>,
  modes: { bracketedPasteMode: false },
  cols: 80,
  rows: 24,
};

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn().mockImplementation(() => ({ ...mockTerminal })),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(() => ({
    fit: vi.fn(),
    dispose: vi.fn(),
  })),
}));

// Mock CSS import
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

// Mock useTheme
let mockTheme = 'dark';
vi.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({
    theme: mockTheme,
    resolvedTheme: mockTheme,
    toggleTheme: vi.fn(),
    setTheme: vi.fn(),
  }),
}));

// Mock socket — one stable instance so emits are observable
const mockSocket = vi.hoisted(() => ({
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  connected: true,
}));

vi.mock('../../../services/socket', () => ({
  getSocket: () => mockSocket,
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
  },
}));

// Mock ResizeObserver
const mockObserve = vi.fn();
const mockDisconnect = vi.fn();
vi.stubGlobal(
  'ResizeObserver',
  vi.fn().mockImplementation(() => ({
    observe: mockObserve,
    disconnect: mockDisconnect,
    unobserve: vi.fn(),
  }))
);

// Mock requestAnimationFrame
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
  cb();
  return 0;
});
vi.stubGlobal('cancelAnimationFrame', vi.fn());

import { Terminal } from '@xterm/xterm';
import { useTerminalStore } from '../../../stores/terminalStore';

describe('TerminalEmulator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTheme = 'dark';
    // Set up a connected terminal session in store
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'connected' as const }],
      ]),
      activeTerminalId: 'term-1',
    });
  });

  afterEach(() => {
    cleanup();
  });

  // TC-TERM-C1: Creates Terminal instance on mount
  it('creates xterm Terminal instance on mount', () => {
    render(<TerminalEmulator terminalId="term-1" />);
    expect(Terminal).toHaveBeenCalledWith(
      expect.objectContaining({
        cursorBlink: true,
        fontSize: 14,
        scrollback: 1000,
      })
    );
  });

  // TC-TERM-C2: Calls terminal.open with container element
  it('calls terminal.open with container ref element', () => {
    render(<TerminalEmulator terminalId="term-1" />);
    // The mock terminal's open should have been called
    const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(instance.open).toHaveBeenCalled();
  });

  // TC-TERM-C3: Disposes terminal on unmount
  // Disposal waits for xterm's write queue (and then a frame — run at once here), so the
  // work xterm deferred runs on a live terminal (RU-12.2 v2 verify22 #41).
  it('calls terminal.dispose on unmount, after the write queue', () => {
    const { unmount } = render(<TerminalEmulator terminalId="term-1" />);
    const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    unmount();
    expect(instance.dispose).not.toHaveBeenCalled();
    const writeCallbacks = instance.write.mock.calls.map((c: unknown[]) => c[1] as () => void);
    writeCallbacks.forEach((cb: () => void) => cb());
    expect(instance.dispose).toHaveBeenCalledTimes(1);
  });

  // TC-TERM-C4: keyboard input flows through the dedicated composition-aware input line —
  // the raw xterm onData capture was retired with the mobile/IME input redesign, leaving
  // xterm as a display-only surface.
  it('routes input through the dedicated input line instead of xterm onData', () => {
    const { container } = render(<TerminalEmulator terminalId="term-1" />);
    const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(instance.onData).not.toHaveBeenCalled();
    expect(container.querySelector('input[type="text"]')).toBeInTheDocument();
  });

  // TC-TERM-C5: Sets up ResizeObserver
  it('sets up ResizeObserver on container', () => {
    render(<TerminalEmulator terminalId="term-1" />);
    expect(mockObserve).toHaveBeenCalled();
  });

  // TC-TERM-C6: Disconnects ResizeObserver on unmount
  it('disconnects ResizeObserver on unmount', () => {
    const { unmount } = render(<TerminalEmulator terminalId="term-1" />);
    unmount();
    expect(mockDisconnect).toHaveBeenCalled();
  });

  // TC-TERM-C7: Shows connecting spinner when status is connecting
  it('shows connecting spinner when status is connecting', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '', status: 'connecting' as const }],
      ]),
      activeTerminalId: 'term-1',
    });
    const { container } = render(<TerminalEmulator terminalId="term-1" />);
    expect(container.textContent).toContain('연결 중...');
  });

  // TC-TERM-C8: Shows disconnected overlay
  it('shows disconnected overlay when status is disconnected', () => {
    useTerminalStore.setState({
      terminals: new Map([
        ['term-1', { terminalId: 'term-1', shell: '/bin/bash', status: 'disconnected' as const }],
      ]),
      activeTerminalId: 'term-1',
    });
    const { container } = render(<TerminalEmulator terminalId="term-1" />);
    expect(container.textContent).toContain('연결이 끊어졌습니다');
  });

  // TC-TERM-C9: Shows exited overlay with exit code
  it('shows exited overlay with exit code', () => {
    useTerminalStore.setState({
      terminals: new Map([
        [
          'term-1',
          { terminalId: 'term-1', shell: '/bin/bash', status: 'exited' as const, exitCode: 130 },
        ],
      ]),
      activeTerminalId: 'term-1',
    });
    const { container } = render(<TerminalEmulator terminalId="term-1" />);
    expect(container.textContent).toContain('프로세스 종료 (code: 130)');
  });

  // TC-TERM-C10: Uses dark theme when theme is dark
  it('applies dark theme to xterm Terminal options', () => {
    mockTheme = 'dark';
    render(<TerminalEmulator terminalId="term-1" />);
    expect(Terminal).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: expect.objectContaining({
          background: '#1a1b26',
          foreground: '#c0caf5',
        }),
      })
    );
  });

  // TC-TERM-C11: Uses light theme when theme is light
  it('applies light theme to xterm Terminal options', () => {
    mockTheme = 'light';
    render(<TerminalEmulator terminalId="term-1" />);
    expect(Terminal).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: expect.objectContaining({
          background: '#f5f5f5',
          foreground: '#343b58',
        }),
      })
    );
  });

  // TC-TERM-C12: Loads FitAddon
  it('loads FitAddon into terminal', () => {
    render(<TerminalEmulator terminalId="term-1" />);
    const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(instance.loadAddon).toHaveBeenCalled();
  });

  // TC-TERM-C13 (ISSUE-121): a replay redraws the screen instead of appending to it
  it('clears the screen before writing a replay payload', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
    const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];

    render(<TerminalEmulator terminalId="term-1" />);
    const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;

    onData({ terminalId: 'term-1', data: 'live chunk' });
    expect(instance.reset).not.toHaveBeenCalled();
    expect(instance.write).toHaveBeenCalledWith('live chunk', expect.any(Function));

    onData({ terminalId: 'term-1', data: 'restored screen', replay: true });
    // The reset is queued behind earlier writes (verify16 #36) — it runs when xterm
    // reaches it, right before the snapshot.
    const writes = instance.write.mock.calls.map((c: unknown[]) => c[0]);
    expect(writes).toEqual(['live chunk', '', 'restored screen']);
    expect(instance.reset).not.toHaveBeenCalled();
    (instance.write.mock.calls[1][1] as () => void)();
    expect(instance.reset).toHaveBeenCalledTimes(1);
    // The viewport may have changed while the socket was dead — push the size again
    expect(mockSocket.emit).toHaveBeenCalledWith(
      'terminal:resize',
      expect.objectContaining({ terminalId: 'term-1' })
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
  });

  // RU-12.2 v2 — input line key relay, paste, IME and resize bookkeeping
  describe('RU-12.2 v2', () => {
    const inputSent = () =>
      mockSocket.emit.mock.calls
        .filter((c) => c[0] === 'terminal:input')
        .map((c) => (c[1] as { data: string }).data);
    const resizesSent = () =>
      mockSocket.emit.mock.calls
        .filter((c) => c[0] === 'terminal:resize')
        .map((c) => `${(c[1] as { cols: number }).cols}x${(c[1] as { rows: number }).rows}`);

    // #1: Home/End and the shell's Ctrl/Alt chords reach the PTY instead of the browser
    it('relays Home/End, Ctrl+letter and Alt+letter to the shell', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const input = getByRole('textbox');

      const ctrlR = fireEvent.keyDown(input, { key: 'r', ctrlKey: true });
      fireEvent.keyDown(input, { key: 'Home' });
      fireEvent.keyDown(input, { key: 'End' });
      fireEvent.keyDown(input, { key: 'x', ctrlKey: true });
      fireEvent.keyDown(input, { key: 'b', altKey: true });

      // fireEvent returns false when the handler called preventDefault — Ctrl+R must not reload
      expect(ctrlR).toBe(false);
      expect(inputSent()).toEqual(['\x12', '\x1b[H', '\x1b[F', '\x18', '\x1bb']);
    });

    it('leaves Ctrl+V to the browser paste', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const notPrevented = fireEvent.keyDown(getByRole('textbox'), { key: 'v', ctrlKey: true });
      expect(notPrevented).toBe(true);
      expect(inputSent()).toEqual([]);
    });

    // #5: a multi-line paste keeps its line breaks (as Enter)
    it('sends a pasted multi-line text with each line break as Enter', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      fireEvent.paste(getByRole('textbox'), {
        clipboardData: { getData: () => 'echo first\necho second' },
      });
      expect(inputSent()).toEqual(['echo first\recho second']);
    });

    it('wraps a paste in bracketed-paste markers when the shell enabled them', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
      instance.modes = { bracketedPasteMode: true };
      fireEvent.paste(getByRole('textbox'), {
        clipboardData: { getData: () => 'a\nb' },
      });
      expect(inputSent()).toEqual(['\x1b[200~a\rb\x1b[201~']);
    });

    // #6: the end of a composition must not swallow the next non-composed input
    it('does not drop the input that follows a finished IME composition', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const input = getByRole('textbox') as HTMLInputElement;

      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: '가' } }); // Chrome: input before compositionend
      fireEvent.compositionEnd(input);
      fireEvent.change(input, { target: { value: '/tmp/path' } });

      expect(inputSent()).toEqual(['가', '/tmp/path']);
    });

    it('does not resend the composed text when the browser fires input after compositionend', () => {
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const input = getByRole('textbox') as HTMLInputElement;

      // Without the deferred clear running yet, Safari's trailing input carries the same text
      vi.stubGlobal('requestAnimationFrame', () => 0);
      try {
        fireEvent.compositionStart(input);
        input.value = '가';
        fireEvent.compositionEnd(input);
        fireEvent.change(input, { target: { value: '가 ' } }); // trailing space ended it
      } finally {
        vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
          cb();
          return 0;
        });
      }
      expect(inputSent()).toEqual(['가', ' ']);
    });

    // #21: one record of the size the PTY was told, whichever path changed it
    it('tells the PTY a font-driven size even when it matches an older font-driven size', () => {
      const { rerender } = render(<TerminalEmulator terminalId="term-1" />);
      const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
      const onResize = (ResizeObserver as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as () => void;

      // The window grows: 100x30 goes out through the container path
      instance.cols = 100;
      instance.rows = 30;
      act(() => onResize());
      // The font grows back to 80x24
      instance.cols = 80;
      instance.rows = 24;
      act(() => useTerminalStore.setState({ fontSize: 16 }));
      rerender(<TerminalEmulator terminalId="term-1" />);

      expect(resizesSent().at(-1)).toBe('80x24');
      act(() => useTerminalStore.setState({ fontSize: 14 }));
    });
  });

  describe('RU-12.2 v2 verify7', () => {
    const acksSent = () =>
      mockSocket.emit.mock.calls.filter((c) => c[0] === 'terminal:ack').map((c) => c[1]);

    // #24: output is acknowledged once xterm has drawn it, not when it arrives
    it('acknowledges output only after xterm reports it drawn', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
      const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];
      render(<TerminalEmulator terminalId="term-1" />);
      const instance = (Terminal as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;

      onData({ terminalId: 'term-1', data: 'restored', replay: true });
      onData({ terminalId: 'term-1', data: 'live' });
      expect(acksSent()).toEqual([]);

      const writeCallbacks = instance.write.mock.calls.map((c: unknown[]) => c[1] as () => void);
      writeCallbacks.forEach((cb: () => void) => cb());
      expect(acksSent()).toEqual([{ terminalId: 'term-1', bytes: 'restored'.length + 'live'.length }]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    });

    // #24: a terminal disposed with writes queued never runs their callbacks
    it('acknowledges still-queued output when the terminal unmounts', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useTerminalStore.getState().setupTerminalListeners(mockSocket as any);
      const onData = mockSocket.on.mock.calls.find((call) => call[0] === 'terminal:data')![1];
      const { unmount } = render(<TerminalEmulator terminalId="term-1" />);

      onData({ terminalId: 'term-1', data: 'queued' });
      expect(acksSent()).toEqual([]);
      unmount();
      expect(acksSent()).toEqual([{ terminalId: 'term-1', bytes: 'queued'.length }]);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      useTerminalStore.getState().cleanupTerminalListeners(mockSocket as any);
    });

    // verify22 #42: a brief disconnect must not drop the input bar's focus
    it('keeps the input bar focused across a brief disconnect', () => {
      const inputSent = () =>
        mockSocket.emit.mock.calls
          .filter((c) => c[0] === 'terminal:input')
          .map((c) => (c[1] as { data: string }).data);
      const setStatus = (status: 'connected' | 'disconnected') =>
        act(() =>
          useTerminalStore.setState({
            terminals: new Map([['term-1', { terminalId: 'term-1', shell: '/bin/bash', status }]]),
          }),
        );
      const { getByRole } = render(<TerminalEmulator terminalId="term-1" />);
      const input = getByRole('textbox') as HTMLInputElement;
      input.focus();

      setStatus('disconnected');
      expect(document.activeElement).toBe(input);
      // Typed while disconnected: neither sent nor left in the bar
      fireEvent.keyDown(input, { key: 'x' });
      fireEvent.change(input, { target: { value: 'x' } });
      expect(inputSent()).toEqual([]);
      expect(input.value).toBe('');

      setStatus('connected');
      expect(document.activeElement).toBe(input);
      fireEvent.keyDown(input, { key: 'a' });
      expect(inputSent()).toEqual(['a']);
    });

    // #29: quick keys keep their size so "Tab"/"Esc" never wrap on a narrow phone
    it('does not let the quick-key row squeeze the keys', () => {
      const { getByTitle } = render(<TerminalEmulator terminalId="term-1" />);
      for (const title of ['Tab', 'Esc', 'Up', 'Ctrl+C', 'Shift']) {
        const key = getByTitle(title);
        expect(key.className).toContain('shrink-0');
        expect(key.className).toContain('whitespace-nowrap');
      }
    });
  });
});
