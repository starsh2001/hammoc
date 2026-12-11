/**
 * RU-06.2 v2 #20 — a failed in-app Claude login reached the client as one English diagnostic
 * string, and the login screens showed it as the headline (a Korean screen read "claude CLI exited
 * (code 0) before login completed"). Nothing told the client which failure it was, so it had no
 * ground to pick its own wording. Every failure now carries its kind next to the diagnostic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  spawnThrows: false,
  onExit: null as ((e: { exitCode: number }) => void) | null,
  disposer: null as (() => void) | null,
}));

vi.mock('../../utils/claudeCredentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/claudeCredentialStore.js')>()),
  readLiveClaudeAccessToken: () => null,
}));
vi.mock('../cliSessionPool.js', () => ({
  cliSessionPool: {
    spawnClaude: () => {
      if (h.spawnThrows) throw new Error('spawn ENOENT');
      return {
        handle: 'login-pty',
        pty: {
          onData: () => {},
          onExit: (fn: (e: { exitCode: number }) => void) => { h.onExit = fn; },
          write: () => {},
          kill: () => {},
        },
      };
    },
    registerDisposer: (_handle: string, fn: () => void) => { h.disposer = fn; },
    dispose: () => h.disposer?.(),
  },
}));
vi.mock('../accountInfoService.js', () => ({ accountInfoService: { refresh: () => Promise.resolve(null) } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { invalidateTokenCache: vi.fn() } }));

import { ClaudeLoginSession, type ClaudeLoginCallbacks } from '../claudeLoginService.js';

function callbacks() {
  return {
    onMethodPrompt: vi.fn(),
    onUrl: vi.fn(),
    onCodePrompt: vi.fn(),
    onLoginFinished: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  } satisfies ClaudeLoginCallbacks;
}

describe('ClaudeLoginSession — failure kind (RU-06.2 v2 #20)', () => {
  let home: string;
  let session: ClaudeLoginSession | null = null;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'hammoc-login-reason-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    h.spawnThrows = false;
    h.onExit = null;
    h.disposer = null;
  });

  afterEach(() => {
    session?.dispose();
    session = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it('a PTY that cannot be spawned fails as start-failed', () => {
    h.spawnThrows = true;
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000);
    session.start();

    expect(cb.onError).toHaveBeenCalledTimes(1);
    expect(cb.onError.mock.calls[0][0]).toMatch(/spawn ENOENT/);
    expect(cb.onError.mock.calls[0][1]).toBe('start-failed');
  });

  it('a CLI that exits before the login completes fails as exited-early', () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000);
    session.start();

    h.onExit!({ exitCode: 0 });

    expect(cb.onError).toHaveBeenCalledWith('claude CLI exited (code 0) before login completed', 'exited-early');
  });

  it('a login that runs out of time fails as timeout', () => {
    vi.useFakeTimers();
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 1_000);
    session.start();

    vi.advanceTimersByTime(1_000);

    expect(cb.onError).toHaveBeenCalledWith('Login timed out', 'timeout');
  });
});
