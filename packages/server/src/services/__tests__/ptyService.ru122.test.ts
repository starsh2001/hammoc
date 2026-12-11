/**
 * PtyService — RU-12.2 v2 #8: the Windows registry PATH read must not run when the
 * module loads (it held up server startup with no time limit), and must be bounded.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const childProcess = vi.hoisted(() => ({
  execSync: vi.fn(() => 'C:\\Machine;C:\\User'),
  execFileSync: vi.fn(() => 'C:\\Machine;C:\\User'),
}));
vi.mock('child_process', () => childProcess);

const spawn = vi.hoisted(() =>
  vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn(), pid: 1 })),
);
vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn }));
vi.mock('../../config/index.js', () => ({
  config: { terminal: { enabled: true, shellTimeout: 30000, maxSessions: 3 } },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('PtyService Windows PATH read (RU-12.2 v2 #8)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('does not run PowerShell when the module loads', async () => {
    await import('../ptyService.js');
    expect(childProcess.execSync).not.toHaveBeenCalled();
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
  });

  it('reads the PATH once, with a time limit, when the first terminal opens', async () => {
    const { ptyService } = await import('../ptyService.js');

    ptyService.createSession('C:\\proj', 'proj');
    ptyService.createSession('C:\\proj', 'proj');

    expect(childProcess.execFileSync).toHaveBeenCalledTimes(1);
    expect(childProcess.execFileSync).toHaveBeenCalledWith(
      expect.stringMatching(/powershell\.exe$/i),
      expect.any(Array),
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
    const env = (spawn.mock.calls[0] as unknown[])[2] as { env: Record<string, string> };
    expect(env.env.Path).toContain('C:\\Machine');
    ptyService.destroyAll();
  });
});

describe('PtyService screen replay (RU-12.2 v2 #7)', () => {
  // The client side of a redraw: reset, then write the snapshot.
  const clientScreen = async (snapshot: string, cols = 80, rows = 24) => {
    const { default: headless } = await import('@xterm/headless');
    const client = new headless.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
    await new Promise<void>((resolve) => client.write(snapshot, resolve));
    return client;
  };
  const viewportText = (client: { buffer: { active: { baseY: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } }; rows: number }) => {
    const buf = client.buffer.active;
    const lines: string[] = [];
    for (let y = buf.baseY; y < buf.baseY + client.rows; y++) lines.push(buf.getLine(y)?.translateToString(true) ?? '');
    return lines.join('\n');
  };

  let ptyService: typeof import('../ptyService.js').ptyService;
  let emit: (data: string) => void;
  let exit: (e: { exitCode: number }) => void;
  let terminalId: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    ({ ptyService } = await import('../ptyService.js'));
    ({ terminalId } = ptyService.createSession('/proj', 'proj'));
    const proc = (spawn.mock.results.at(-1) as { value: { onData: ReturnType<typeof vi.fn>; onExit: ReturnType<typeof vi.fn> } }).value;
    emit = proc.onData.mock.calls[0][0];
    exit = proc.onExit.mock.calls[0][0];
  });

  afterEach(() => {
    ptyService.destroyAll();
  });

  const snapshotOf = (subscriber = 'sock') =>
    new Promise<string>((resolve) => ptyService.replayScreen(terminalId, subscriber, resolve));

  it('restores a full-screen program that entered the alternate screen long before the redraw', async () => {
    emit('$ vim notes.txt\r\n');
    emit('\x1b[?1049h\x1b[H\x1b[2J');
    // Far more redraw traffic than any byte tail would keep — the entry above scrolls out of a tail.
    for (let i = 0; i < 3000; i++) emit(`\x1b[H\x1b[1;7mframe ${i}\x1b[0m\x1b[2;1H~`);

    const client = await clientScreen(await snapshotOf());

    expect(client.buffer.active.type).toBe('alternate');
    expect(viewportText(client)).toMatch(/^frame 2999\n~/);
    client.dispose();
  });

  it('never starts the redraw in the middle of an escape sequence', async () => {
    emit('ready');
    // A colour sequence split across chunks, exactly where a byte tail could have been cut.
    emit('\x1b[3');
    emit('1mRED\x1b[0m done');

    const client = await clientScreen(await snapshotOf());
    expect(viewportText(client)).toBe('readyRED done' + '\n'.repeat(23));
    client.dispose();
  });

  it('restores terminal modes the shell turned on, such as bracketed paste', async () => {
    emit('\x1b[?2004h$ ');
    const client = await clientScreen(await snapshotOf());
    expect(client.modes.bracketedPasteMode).toBe(true);
    client.dispose();
  });

  it('draws at the size the PTY was last given', async () => {
    ptyService.resize(terminalId, 20, 5);
    emit('x'.repeat(30));
    const client = await clientScreen(await snapshotOf(), 20, 5);
    expect(viewportText(client).split('\n').slice(0, 2)).toEqual(['x'.repeat(20), 'x'.repeat(10)]);
    client.dispose();
  });

  it('delivers output produced while the snapshot is being prepared after it, in order', async () => {
    const received: string[] = [];
    ptyService.onData(terminalId, 'sock', (d) => received.push(`live:${d}`));
    emit('before\r\n');
    const done = new Promise<void>((resolve) =>
      ptyService.replayScreen(terminalId, 'sock', (s) => {
        received.push(`snapshot:${s}`);
        resolve();
      }),
    );
    emit('after-1\r\n');
    emit('after-2\r\n');
    await done;
    await new Promise((r) => setTimeout(r, 0));

    expect(received).toEqual([
      'live:before\r\n',
      expect.stringMatching(/^snapshot:before/),
      'live:after-1\r\n',
      'live:after-2\r\n',
    ]);
    // The snapshot is the screen as of the request — the held output is not in it as well
    expect(received[1]).not.toContain('after-1');
    // Later output flows live again
    emit('later');
    expect(received.at(-1)).toBe('live:later');
  });

  it('holds only the subscriber that asked — others keep receiving live', async () => {
    const other: string[] = [];
    ptyService.onData(terminalId, 'sock', () => {});
    ptyService.onData(terminalId, 'other', (d) => other.push(d));
    emit('a');
    const done = snapshotOf('sock');
    emit('b');
    expect(other).toEqual(['a', 'b']);
    await done;
  });

  it('hands over held output when the session exits before the snapshot is ready', () => {
    const received: string[] = [];
    ptyService.onData(terminalId, 'sock', (d) => received.push(d));
    emit('hello');
    ptyService.replayScreen(terminalId, 'sock', () => received.push('SNAPSHOT'));
    emit('bye\r\n');
    exit({ exitCode: 0 });
    expect(received).toEqual(['hello', 'bye\r\n']);
  });

  it('sends nothing when the session has produced nothing yet', async () => {
    const send = vi.fn();
    ptyService.replayScreen(terminalId, 'sock', send);
    await new Promise((r) => setTimeout(r, 20));
    expect(send).not.toHaveBeenCalled();
  });
});
