/**
 * PTY Service Tests
 * [Source: Story 17.1 - Task 7]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TERMINAL_ERRORS } from '@hammoc/shared';

// Mock node-pty
const mockWrite = vi.fn();
const mockResize = vi.fn();
const mockKill = vi.fn();
const mockOnData = vi.fn();
const mockOnExit = vi.fn();

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({
  spawn: vi.fn(() => ({
    write: mockWrite,
    resize: mockResize,
    kill: mockKill,
    onData: mockOnData,
    onExit: mockOnExit,
    pid: 12345,
  })),
}));

// Mock config
vi.mock('../../config/index.js', () => ({
  config: {
    terminal: {
      enabled: true,
      shellTimeout: 30000,
      maxSessions: 3,
    },
  },
}));

// Mock logger
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Import after mocks
import { ptyService } from '../ptyService.js';
import * as nodePty from '@homebridge/node-pty-prebuilt-multiarch';

describe('PtyService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Clean up any existing sessions
    ptyService.destroyAll();
  });

  afterEach(() => {
    vi.useRealTimers();
    ptyService.destroyAll();
  });

  describe('createSession', () => {
    it('creates a new PTY session and returns terminalId and shell', () => {
      const result = ptyService.createSession('/test/path', 'test-project');

      expect(result.terminalId).toBeDefined();
      expect(typeof result.terminalId).toBe('string');
      expect(result.shell).toBeDefined();
      expect(nodePty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        [],
        expect.objectContaining({
          name: 'xterm-256color',
          cols: 80,
          rows: 24,
          cwd: '/test/path',
        }),
      );
    });

    it('uses correct shell for the current platform', () => {
      const result = ptyService.createSession('/test/path', 'test-project');

      if (process.platform === 'win32') {
        // shell may be an absolute path (e.g. C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe)
        // to bypass PATH resolution — match by suffix.
        expect(result.shell).toMatch(/powershell\.exe$/i);
      } else {
        expect(result.shell).toBeTruthy();
      }
    });

    it('registers onData and onExit listeners', () => {
      ptyService.createSession('/test/path', 'test-project');

      expect(mockOnData).toHaveBeenCalledWith(expect.any(Function));
      expect(mockOnExit).toHaveBeenCalledWith(expect.any(Function));
    });

    it('throws MAX_SESSIONS_REACHED when max sessions exceeded', () => {
      // maxSessions is 3 in mock config
      ptyService.createSession('/test/path', 'p1');
      ptyService.createSession('/test/path', 'p2');
      ptyService.createSession('/test/path', 'p3');

      expect(() => ptyService.createSession('/test/path', 'p4')).toThrow(
        TERMINAL_ERRORS.MAX_SESSIONS_REACHED.message,
      );

      try {
        ptyService.createSession('/test/path', 'p4');
      } catch (err) {
        expect((err as Error & { code: string }).code).toBe(TERMINAL_ERRORS.MAX_SESSIONS_REACHED.code);
      }
    });

    it('throws PTY_SPAWN_ERROR when pty.spawn fails', () => {
      vi.mocked(nodePty.spawn).mockImplementationOnce(() => {
        throw new Error('spawn failed');
      });

      expect(() => ptyService.createSession('/test/path', 'test-project')).toThrow(
        TERMINAL_ERRORS.PTY_SPAWN_ERROR.message,
      );
    });
  });

  describe('getSession / getSessionsByProject', () => {
    it('returns session data by terminalId', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const session = ptyService.getSession(terminalId);

      expect(session).toBeDefined();
      expect(session!.terminalId).toBe(terminalId);
      expect(session!.projectSlug).toBe('proj');
    });

    it('returns undefined for non-existent session', () => {
      expect(ptyService.getSession('non-existent')).toBeUndefined();
    });

    it('returns sessions by project slug', () => {
      ptyService.createSession('/test/path', 'proj-a');
      ptyService.createSession('/test/path', 'proj-a');
      ptyService.createSession('/test/path', 'proj-b');

      const sessionsA = ptyService.getSessionsByProject('proj-a');
      const sessionsB = ptyService.getSessionsByProject('proj-b');

      expect(sessionsA).toHaveLength(2);
      expect(sessionsB).toHaveLength(1);
    });
  });

  describe('writeInput', () => {
    it('writes data to PTY', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.writeInput(terminalId, 'hello');

      expect(mockWrite).toHaveBeenCalledWith('hello');
    });

    it('throws TERMINAL_NOT_FOUND for non-existent session', () => {
      expect(() => ptyService.writeInput('non-existent', 'data')).toThrow(
        TERMINAL_ERRORS.TERMINAL_NOT_FOUND.message,
      );
    });
  });

  describe('resize', () => {
    it('resizes PTY with valid dimensions', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.resize(terminalId, 120, 40);

      expect(mockResize).toHaveBeenCalledWith(120, 40);
    });

    it('throws TERMINAL_NOT_FOUND for non-existent session', () => {
      expect(() => ptyService.resize('non-existent', 80, 24)).toThrow(
        TERMINAL_ERRORS.TERMINAL_NOT_FOUND.message,
      );
    });

    it('throws INVALID_DIMENSIONS for zero cols', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');

      expect(() => ptyService.resize(terminalId, 0, 24)).toThrow(
        TERMINAL_ERRORS.INVALID_DIMENSIONS.message,
      );
    });

    it('throws INVALID_DIMENSIONS for negative rows', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');

      expect(() => ptyService.resize(terminalId, 80, -1)).toThrow(
        TERMINAL_ERRORS.INVALID_DIMENSIONS.message,
      );
    });

    it('throws INVALID_DIMENSIONS for non-integer values', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');

      expect(() => ptyService.resize(terminalId, 80.5, 24)).toThrow(
        TERMINAL_ERRORS.INVALID_DIMENSIONS.message,
      );
    });
  });

  describe('closeSession', () => {
    it('kills PTY and removes session from map', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.closeSession(terminalId);

      expect(mockKill).toHaveBeenCalled();
      expect(ptyService.getSession(terminalId)).toBeUndefined();
    });

    it('does nothing for non-existent session', () => {
      expect(() => ptyService.closeSession('non-existent')).not.toThrow();
    });
  });

  describe('scheduleCleanup / cancelCleanup', () => {
    it('removes session after timeout', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.scheduleCleanup(terminalId);

      expect(ptyService.getSession(terminalId)).toBeDefined();

      vi.advanceTimersByTime(30000); // default shellTimeout

      expect(ptyService.getSession(terminalId)).toBeUndefined();
      expect(mockKill).toHaveBeenCalled();
    });

    it('does not remove session before timeout', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.scheduleCleanup(terminalId);

      vi.advanceTimersByTime(15000); // half of timeout

      expect(ptyService.getSession(terminalId)).toBeDefined();
    });

    it('cancels cleanup and keeps session', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.scheduleCleanup(terminalId);
      ptyService.cancelCleanup(terminalId);

      vi.advanceTimersByTime(60000); // well past timeout

      expect(ptyService.getSession(terminalId)).toBeDefined();
    });

    it('uses custom delay when provided', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      ptyService.scheduleCleanup(terminalId, 5000);

      vi.advanceTimersByTime(4999);
      expect(ptyService.getSession(terminalId)).toBeDefined();

      vi.advanceTimersByTime(1);
      expect(ptyService.getSession(terminalId)).toBeUndefined();
    });
  });

  describe('onData / onExit callbacks', () => {
    it('registers and invokes onData callback', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const callback = vi.fn();
      ptyService.onData(terminalId, 'socket-1', callback);

      // Simulate PTY data by calling the registered onData handler
      const onDataHandler = mockOnData.mock.calls[0][0];
      onDataHandler('test output');

      expect(callback).toHaveBeenCalledWith('test output');
    });

    it('registers and invokes onExit callback', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const callback = vi.fn();
      ptyService.onExit(terminalId, 'socket-1', callback);

      // Simulate PTY exit
      const onExitHandler = mockOnExit.mock.calls[0][0];
      onExitHandler({ exitCode: 0 });

      expect(callback).toHaveBeenCalledWith(0);
    });

    it('removes session from map when PTY exits', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      expect(ptyService.getSession(terminalId)).toBeDefined();

      // Simulate PTY exit — should auto-remove session
      const onExitHandler = mockOnExit.mock.calls[0][0];
      onExitHandler({ exitCode: 0 });

      expect(ptyService.getSession(terminalId)).toBeUndefined();
    });
  });

  describe('multi-subscriber fan-out (a session shared across sockets)', () => {
    it('delivers output to every subscriber, not just the last one to bind', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const socketA = vi.fn();
      const socketB = vi.fn();
      ptyService.onData(terminalId, 'socket-a', socketA);
      ptyService.onData(terminalId, 'socket-b', socketB);

      const onDataHandler = mockOnData.mock.calls[0][0];
      onDataHandler('shared output');

      expect(socketA).toHaveBeenCalledWith('shared output');
      expect(socketB).toHaveBeenCalledWith('shared output');
    });

    it('re-binding one subscriber (reattach) does not evict another', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const socketA = vi.fn();
      const socketB = vi.fn();
      ptyService.onData(terminalId, 'socket-a', socketA);
      ptyService.onData(terminalId, 'socket-b', socketB);

      // Window A's renderer remounts → reattach re-registers A's callback
      const socketA2 = vi.fn();
      ptyService.onData(terminalId, 'socket-a', socketA2);

      const onDataHandler = mockOnData.mock.calls[0][0];
      onDataHandler('after reattach');

      expect(socketA2).toHaveBeenCalledWith('after reattach');
      expect(socketA).not.toHaveBeenCalled(); // replaced, not doubled
      expect(socketB).toHaveBeenCalledWith('after reattach'); // untouched
    });

    it('detachSubscriber removes only that subscriber', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const socketA = vi.fn();
      const socketB = vi.fn();
      ptyService.onData(terminalId, 'socket-a', socketA);
      ptyService.onData(terminalId, 'socket-b', socketB);

      ptyService.detachSubscriber(terminalId, 'socket-a');

      const onDataHandler = mockOnData.mock.calls[0][0];
      onDataHandler('after detach');

      expect(socketA).not.toHaveBeenCalled();
      expect(socketB).toHaveBeenCalledWith('after detach');
    });

    it('broadcasts exit to all subscribers', () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const exitA = vi.fn();
      const exitB = vi.fn();
      ptyService.onExit(terminalId, 'socket-a', exitA);
      ptyService.onExit(terminalId, 'socket-b', exitB);

      const onExitHandler = mockOnExit.mock.calls[0][0];
      onExitHandler({ exitCode: 0 });

      expect(exitA).toHaveBeenCalledWith(0);
      expect(exitB).toHaveBeenCalledWith(0);
    });
  });

  describe('replayScreen (ISSUE-121 replay)', () => {
    // The server-side emulator parses on its own timer queue.
    beforeEach(() => {
      vi.useRealTimers();
    });

    const snapshotOf = (terminalId: string) =>
      new Promise<string>((resolve) => ptyService.replayScreen(terminalId, 'sock', resolve));

    it('keeps recent output so a rebinding socket can redraw the screen', async () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const onDataHandler = mockOnData.mock.calls[0][0];

      onDataHandler('first line\r\n');
      onDataHandler('second line\r\n');

      expect(await snapshotOf(terminalId)).toMatch(/^first line\r\nsecond line/);
    });

    it('keeps output produced while no socket is listening', async () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const onDataHandler = mockOnData.mock.calls[0][0];

      // No onData callback registered — this is the blind window after a resume
      onDataHandler('output nobody saw\r\n');

      expect(await snapshotOf(terminalId)).toContain('output nobody saw');
    });

    it('stays bounded on a fast-scrolling session, keeping the newest output', async () => {
      const { terminalId } = ptyService.createSession('/test/path', 'proj');
      const onDataHandler = mockOnData.mock.calls[0][0];

      for (let i = 0; i < 5000; i++) onDataHandler(`line ${i}\r\n`);
      onDataHandler('NEWEST');

      const snapshot = await snapshotOf(terminalId);
      // Scrollback is capped at the client's 1000 lines — not the 5000 written
      expect(snapshot).not.toContain('line 100\r\n');
      expect(snapshot).toContain('line 4999');
      expect(snapshot.endsWith('NEWEST')).toBe(true);
    });

    it('sends nothing for an unknown session', () => {
      const send = vi.fn();
      ptyService.replayScreen('non-existent', 'sock', send);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('destroyAll', () => {
    it('destroys all sessions', () => {
      ptyService.createSession('/test/path', 'p1');
      ptyService.createSession('/test/path', 'p2');
      ptyService.createSession('/test/path', 'p3');

      expect(ptyService.getSessionsByProject('p1')).toHaveLength(1);

      ptyService.destroyAll();

      expect(ptyService.getSessionsByProject('p1')).toHaveLength(0);
      expect(ptyService.getSessionsByProject('p2')).toHaveLength(0);
      expect(ptyService.getSessionsByProject('p3')).toHaveLength(0);
      expect(mockKill).toHaveBeenCalledTimes(3);
    });

    it('handles empty sessions gracefully', () => {
      expect(() => ptyService.destroyAll()).not.toThrow();
    });
  });

  describe('OS-specific shell selection', () => {
    it('selects powershell.exe on win32', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

      const { shell } = ptyService.createSession('/test/path', 'proj');
      expect(shell).toMatch(/powershell\.exe$/i);

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    });

    it('selects SHELL env or /bin/zsh on darwin', () => {
      const originalPlatform = process.platform;
      const originalShell = process.env.SHELL;
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      delete process.env.SHELL;

      const { shell } = ptyService.createSession('/test/path', 'proj');
      expect(shell).toBe('/bin/zsh');

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalShell) process.env.SHELL = originalShell;
    });

    it('selects SHELL env or /bin/bash on linux', () => {
      const originalPlatform = process.platform;
      const originalShell = process.env.SHELL;
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      delete process.env.SHELL;

      const { shell } = ptyService.createSession('/test/path', 'proj');
      expect(shell).toBe('/bin/bash');

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalShell) process.env.SHELL = originalShell;
    });

    it('uses SHELL env variable when set on non-windows', () => {
      const originalPlatform = process.platform;
      const originalShell = process.env.SHELL;
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      process.env.SHELL = '/usr/bin/fish';

      const { shell } = ptyService.createSession('/test/path', 'proj');
      expect(shell).toBe('/usr/bin/fish');

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalShell) {
        process.env.SHELL = originalShell;
      } else {
        delete process.env.SHELL;
      }
    });
  });
});
