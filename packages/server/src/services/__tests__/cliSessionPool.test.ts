/**
 * CLI Session Pool Tests (Epic 32 — Story 32.4)
 *
 * Verifies the isolated PTY pool that backs the CLI conversation engine:
 * spawn argument forwarding, env scrub, lifecycle (register/dispose/destroyAll),
 * kill-exception absorption, and — critically — that CLI PTYs never touch the
 * web terminal pool (`ptyService`) so the dashboard's active-terminal count is
 * unaffected (Sprint §9.2 #3, spike §9-3).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock node-pty (shared by both ptyService and cliSessionPool).
const mockWrite = vi.fn();
const mockKill = vi.fn();
const mockOnData = vi.fn();
const mockOnExit = vi.fn();

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({
  spawn: vi.fn(() => ({
    write: mockWrite,
    resize: vi.fn(),
    kill: mockKill,
    onData: mockOnData,
    onExit: mockOnExit,
    pid: 4242,
  })),
}));

// Mock child_process so the windowsSystemPath IIFE and `where claude` probe never
// shell out for real (deterministic across machines / CI).
vi.mock('child_process', () => ({
  execSync: vi.fn(() => ''),
}));

// Mock config for ptyService (terminal pool) — needed to create a control session.
vi.mock('../../config/index.js', () => ({
  config: {
    terminal: { enabled: true, shellTimeout: 30000, maxSessions: 5 },
  },
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

// Import after mocks.
import os from 'os';
import { cliSessionPool } from '../cliSessionPool.js';
import { ptyService } from '../ptyService.js';
import * as nodePty from '@homebridge/node-pty-prebuilt-multiarch';

describe('cliSessionPool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cliSessionPool.destroyAll();
    ptyService.destroyAll();
  });

  afterEach(() => {
    cliSessionPool.destroyAll();
    ptyService.destroyAll();
  });

  describe('spawnClaude', () => {
    it('spawns with the given interactive args, cwd, and xterm env (no transformation)', () => {
      const args = ['--permission-mode', 'default', '--model', 'opus'];
      const { handle, pty } = cliSessionPool.spawnClaude({ cwd: '/proj', args });

      expect(handle).toBeTruthy();
      expect(pty).toBeDefined();
      expect(nodePty.spawn).toHaveBeenCalledWith(
        expect.any(String),
        args,
        expect.objectContaining({ name: 'xterm-256color', cwd: '/proj' }),
      );
      // No headless flags are introduced by the pool — it forwards args verbatim.
      const forwardedArgs = vi.mocked(nodePty.spawn).mock.calls[0][1] as string[];
      expect(forwardedArgs).not.toContain('--print');
      expect(forwardedArgs).not.toContain('-p');
      expect(forwardedArgs).not.toContain('--output-format');
    });

    it('strips the "inside claude" env signals before spawning', () => {
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
      process.env.CLAUDE_CODE_SSE_PORT = '5599';

      cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });

      const spawnEnv = (vi.mocked(nodePty.spawn).mock.calls[0][2] as { env: Record<string, string> }).env;
      expect(spawnEnv.CLAUDECODE).toBeUndefined();
      expect(spawnEnv.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(spawnEnv.CLAUDE_CODE_SSE_PORT).toBeUndefined();

      delete process.env.CLAUDECODE;
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
      delete process.env.CLAUDE_CODE_SSE_PORT;
    });

    it('registers each spawned PTY in the pool', () => {
      expect(cliSessionPool.size).toBe(0);
      const { handle } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      expect(cliSessionPool.size).toBe(1);
      expect(cliSessionPool.has(handle)).toBe(true);
    });
  });

  describe('extraEnv (Story BS-7 — BROWSER=none for in-app login)', () => {
    it('merges extraEnv LAST into the spawn env without dropping inherited vars', () => {
      process.env.HAMMOC_TEST_VAR = 'keep-me';
      cliSessionPool.spawnClaude({ cwd: os.tmpdir(), args: [], extraEnv: { BROWSER: 'none' } });

      const spawnEnv = (vi.mocked(nodePty.spawn).mock.calls[0][2] as { env: Record<string, string> }).env;
      expect(spawnEnv.BROWSER).toBe('none'); // merged in
      expect(spawnEnv.HAMMOC_TEST_VAR).toBe('keep-me'); // inherited env preserved (no clobber)

      delete process.env.HAMMOC_TEST_VAR;
    });

    it('a login-style spawn (tmpdir + extraEnv) does not register a terminal-pool session (AC23)', () => {
      ptyService.createSession('/proj', 'proj-slug'); // one real terminal
      cliSessionPool.spawnClaude({ cwd: os.tmpdir(), args: [], extraEnv: { BROWSER: 'none' } });

      expect(cliSessionPool.size).toBe(1);
      expect(ptyService.getSessionsByProject('proj-slug')).toHaveLength(1); // untouched
    });
  });

  describe('removeEnv (RU-06.1 v2 verify15 new-A — login PTY must not inherit the API key)', () => {
    const KEY = 'ANTHROPIC_API_KEY';
    let saved: string | undefined;
    beforeEach(() => { saved = process.env[KEY]; process.env[KEY] = 'sk-ant-test-inherited'; });
    afterEach(() => { if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved; });

    const spawnEnv = () =>
      (vi.mocked(nodePty.spawn).mock.calls[0][2] as { env: Record<string, string> }).env;
    const hasVar = (env: Record<string, string>, name: string) =>
      Object.keys(env).some((k) => (process.platform === 'win32' ? k.toUpperCase() === name : k === name));

    it('drops the listed inherited variables and keeps the rest', () => {
      process.env.HAMMOC_TEST_VAR = 'keep-me';
      cliSessionPool.spawnClaude({ cwd: os.tmpdir(), args: [], extraEnv: { BROWSER: 'none' }, removeEnv: [KEY] });

      const env = spawnEnv();
      expect(hasVar(env, KEY)).toBe(false);
      expect(env.HAMMOC_TEST_VAR).toBe('keep-me');
      expect(env.BROWSER).toBe('none');
      delete process.env.HAMMOC_TEST_VAR;
    });

    it('leaves the variable in place when no removal list is given (chat engine spawns)', () => {
      cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      expect(spawnEnv()[KEY]).toBe('sk-ant-test-inherited');
    });
  });

  describe('interrupt', () => {
    it('writes Ctrl+C to the PTY without removing it', () => {
      const { handle } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      cliSessionPool.interrupt(handle);
      expect(mockWrite).toHaveBeenCalledWith('\x03');
      expect(cliSessionPool.has(handle)).toBe(true);
    });
  });

  describe('guarded write (2026-09-01 EPIPE runaway prevention)', () => {
    it('forwards a normal write while the PTY is alive', () => {
      const { pty } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      pty.write('hello');
      expect(mockWrite).toHaveBeenCalledWith('hello');
    });

    it('makes writes a no-op after the PTY exits (no throw, no forward)', () => {
      const { pty } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      // Fire the onExit listener the pool registered (first onExit registration).
      const exitCb = mockOnExit.mock.calls[0][0] as (e: { exitCode: number }) => void;
      exitCb({ exitCode: 0 });

      expect(() => pty.write('after-exit')).not.toThrow();
      expect(mockWrite).not.toHaveBeenCalledWith('after-exit');
    });

    it('absorbs an EPIPE thrown by the underlying write instead of letting it bubble', () => {
      const { pty } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      mockWrite.mockImplementationOnce(() => {
        const err = new Error('write EPIPE') as NodeJS.ErrnoException;
        err.code = 'EPIPE';
        throw err;
      });

      // The first write hits EPIPE (swallowed); subsequent writes are no-ops (dead pipe).
      expect(() => pty.write('doomed')).not.toThrow();
      mockWrite.mockClear();
      pty.write('again');
      expect(mockWrite).not.toHaveBeenCalled();
    });

    it('re-throws a non-pipe write error (does not silently mask real faults)', () => {
      const { pty } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      mockWrite.mockImplementationOnce(() => {
        throw new Error('some other failure');
      });
      expect(() => pty.write('x')).toThrow('some other failure');
    });
  });

  describe('dispose', () => {
    it('runs the registered disposer, kills the PTY, and removes it from the pool', () => {
      const { handle } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      const disposer = vi.fn();
      cliSessionPool.registerDisposer(handle, disposer);

      cliSessionPool.dispose(handle);

      expect(disposer).toHaveBeenCalledTimes(1);
      expect(mockKill).toHaveBeenCalledTimes(1);
      expect(cliSessionPool.has(handle)).toBe(false);
      expect(cliSessionPool.size).toBe(0);
    });

    it('absorbs a kill() exception (Windows ConPTY shutdown noise)', () => {
      mockKill.mockImplementationOnce(() => {
        throw new Error('AttachConsole failed');
      });
      const { handle } = cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });

      expect(() => cliSessionPool.dispose(handle)).not.toThrow();
      expect(cliSessionPool.has(handle)).toBe(false);
    });

    it('is a no-op for an unknown handle', () => {
      expect(() => cliSessionPool.dispose('does-not-exist')).not.toThrow();
    });
  });

  describe('destroyAll', () => {
    it('disposes every CLI PTY', () => {
      cliSessionPool.spawnClaude({ cwd: '/a', args: [] });
      cliSessionPool.spawnClaude({ cwd: '/b', args: [] });
      expect(cliSessionPool.size).toBe(2);

      cliSessionPool.destroyAll();

      expect(cliSessionPool.size).toBe(0);
      expect(mockKill).toHaveBeenCalledTimes(2);
    });
  });

  describe('isolation from ptyService (dashboard active-terminal count)', () => {
    it('spawning CLI PTYs does not register any terminal-pool session', () => {
      ptyService.createSession('/proj', 'proj-slug'); // one real terminal

      cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });
      cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });

      // CLI pool grew; terminal pool is untouched (still exactly the one terminal).
      expect(cliSessionPool.size).toBe(2);
      expect(ptyService.getSessionsByProject('proj-slug')).toHaveLength(1);
    });

    it('destroying the CLI pool leaves terminal-pool sessions intact', () => {
      ptyService.createSession('/proj', 'proj-slug');
      cliSessionPool.spawnClaude({ cwd: '/proj', args: [] });

      cliSessionPool.destroyAll();

      expect(cliSessionPool.size).toBe(0);
      expect(ptyService.getSessionsByProject('proj-slug')).toHaveLength(1);
    });
  });
});
