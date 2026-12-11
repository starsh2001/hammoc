/**
 * PtyService — RU-12.2 v2 verify20 #39: a new shell must be born at the size of the
 * screen it will be shown in. A shell that draws its first prompt at the default 80
 * columns and is resized afterwards redraws it from the 80-column line count, so a
 * prompt longer than the real screen leaves a fragment behind.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spawn = vi.hoisted(() =>
  vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn(), pid: 1 })),
);
vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn }));
vi.mock('../../config/index.js', () => ({
  config: { terminal: { enabled: true, shellTimeout: 30000, maxSessions: 10 } },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('PtyService initial size (RU-12.2 v2 verify20 #39)', () => {
  let ptyService: typeof import('../ptyService.js').ptyService;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    ({ ptyService } = await import('../ptyService.js'));
  });

  afterEach(() => {
    ptyService.destroyAll();
  });

  const spawnSize = () => {
    const opts = (spawn.mock.calls.at(-1) as unknown[])[2] as { cols: number; rows: number };
    return { cols: opts.cols, rows: opts.rows };
  };
  const screenSize = (terminalId: string) => {
    const screen = (ptyService.getSession(terminalId) as unknown as { screen: { cols: number; rows: number } }).screen;
    return { cols: screen.cols, rows: screen.rows };
  };

  it('starts the shell and the server-side screen at the requested size', () => {
    const { terminalId } = ptyService.createSession('/proj', 'proj', { cols: 37, rows: 19 });
    expect(spawnSize()).toEqual({ cols: 37, rows: 19 });
    expect(screenSize(terminalId)).toEqual({ cols: 37, rows: 19 });
  });

  it('falls back to 80x24 when no size is sent (older clients)', () => {
    const { terminalId } = ptyService.createSession('/proj', 'proj');
    expect(spawnSize()).toEqual({ cols: 80, rows: 24 });
    expect(screenSize(terminalId)).toEqual({ cols: 80, rows: 24 });
  });

  it.each([
    [{ cols: 0, rows: 10 }],
    [{ cols: 40, rows: -1 }],
    [{ cols: 40.5, rows: 10 }],
    [{ cols: '40', rows: 10 }],
    [{ cols: 40 }],
  ])('falls back to 80x24 for an invalid size %o', (size) => {
    const { terminalId } = ptyService.createSession('/proj', 'proj', size as { cols?: unknown; rows?: unknown });
    expect(spawnSize()).toEqual({ cols: 80, rows: 24 });
    expect(screenSize(terminalId)).toEqual({ cols: 80, rows: 24 });
  });
});
