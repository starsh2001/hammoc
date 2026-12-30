/**
 * The app-server is spawned as the engine itself — never through cmd.exe (2026-12-14).
 * Through cmd.exe the process Hammoc held was the shell: when the tree kill failed, the
 * fallback killed only cmd.exe and codex.exe ran on with no parent (five 0.164.0
 * app-servers found alive for days). The kill-path behaviour was verified live against
 * the managed codex.exe; this pins the spawn shape that makes it hold.
 */

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: spawnMock,
}));

const { CodexAppServerClient } = await import('../codexAppServerClient.js');

describe('codex app-server spawn', () => {
  // The first spawn in a fresh home may be the override-less primer lifetime; every spawn
  // goes through the same function, so the shape below holds for the turn's own too.
  it('spawns the binary directly — no shell on any platform', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    spawnMock.mockReturnValue(child);
    const client = new CodexAppServerClient({
      binaryPath: 'C:\\Users\\me\\.hammoc\\bin\\codex\\0.177.4\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe',
      cwd: 'D:\\work',
      configOverrides: ['windows.sandbox="unelevated"'],
    });
    void client.start().catch(() => {});
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const [file, args, options] = spawnMock.mock.calls[0];
    expect(file).toBe('C:\\Users\\me\\.hammoc\\bin\\codex\\0.177.4\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe');
    expect(args[0]).toBe('app-server');
    expect(options.shell).toBeUndefined();
    expect(options.cwd).toBe('D:\\work');
    child.emit('exit', 0, null);
  });
});
