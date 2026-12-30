/**
 * RU-06.1 v2 verify9 new-1 — the in-app Claude login answered the folder trust prompt with a blind
 * Enter. claude v2.1.310 lists "No, exit" first with the cursor on it, so on a PC where the login's
 * working folder was not yet trusted (a fresh install's first login) the engine exited and the
 * login failed with "claude CLI exited (code 1) before login completed". The working folder was
 * `os.tmpdir()`, so accepting the prompt trusted every folder under it.
 *
 * The trust screen is replayed from the real capture (`cli-login-failure.b64.txt`, recorded by
 * `scripts/probe-ru061-login-completion.mjs claude-fail` in an isolated home) through a fake PTY.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  onData: null as ((data: string) => void) | null,
  writes: [] as string[],
  spawnCwd: undefined as string | undefined,
  disposer: null as (() => void) | null,
}));

vi.mock('../../utils/claudeCredentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/claudeCredentialStore.js')>()),
  readLiveClaudeAccessToken: () => null,
}));
vi.mock('../cliSessionPool.js', () => ({
  cliSessionPool: {
    spawnClaude: (opts: { cwd?: string }) => {
      h.spawnCwd = opts.cwd;
      return {
        handle: 'login-pty',
        pty: {
          onData: (fn: (data: string) => void) => { h.onData = fn; },
          onExit: () => {},
          write: (data: string) => { h.writes.push(data); },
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

import { ClaudeLoginSession, trustPromptMove, type ClaudeLoginCallbacks } from '../claudeLoginService.js';

const CAPTURE = Buffer.from(
  readFileSync(new URL('./fixtures/cli-login-failure.b64.txt', import.meta.url), 'utf8').trim(),
  'base64',
).toString('utf8');
// The capture's three boot stages: the trust prompt as first painted (cursor on "No, exit"), the
// repaint after one Down arrow (cursor on "Yes"), and the REPL that replaces it after Enter.
const MOVED = CAPTURE.indexOf('\x1b[14;2H');
const REPL = CAPTURE.indexOf('\x1b[H\x1b[K\r\n', MOVED);
const TRUST_FIRST_PAINT = CAPTURE.slice(0, MOVED);
const TRUST_AFTER_DOWN = CAPTURE.slice(MOVED, REPL);
// Up to the engine's echo of the typed `/login` — the frames after it answer keys not yet sent
// (RU-06.1 v2 verify17 new-A: the boot gate now reads the settled screen, not just the `❯`).
const REPL_BOOT = CAPTURE.slice(REPL, CAPTURE.indexOf('/login', REPL));

const DOWN = '\x1b[B';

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

describe('ClaudeLoginSession — folder trust prompt (RU-06.1 v2 verify9 new-1)', () => {
  let home: string;
  let session: ClaudeLoginSession | null = null;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'hammoc-login-trust-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    h.onData = null;
    h.writes = [];
    h.spawnCwd = undefined;
    h.disposer = null;
  });

  afterEach(() => {
    session?.dispose();
    session = null;
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it('the real trust screen (cursor on "No, exit") is answered with Down, then Enter on "Yes", then /login', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000);
    session.start();

    h.onData!(TRUST_FIRST_PAINT);
    await vi.waitFor(() => expect(h.writes.length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(h.writes).toEqual([DOWN]); // never Enter while "No, exit" is selected

    h.onData!(TRUST_AFTER_DOWN);
    await vi.waitFor(() => expect(h.writes).toEqual([DOWN, '\r']), { timeout: 3_000 });

    // The trust prompt's own `❯` is no input box: the REPL painting its banner is not yet ready
    // for `/login` (typed keys before its input box are lost — measured against the real CLI).
    const box = REPL_BOOT.indexOf('❯');
    h.onData!(REPL_BOOT.slice(0, box));
    await new Promise((r) => setTimeout(r, 800));
    expect(h.writes).toEqual([DOWN, '\r']);

    h.onData!(REPL_BOOT.slice(box));
    await vi.waitFor(() => expect(h.writes).toContain('/login'), { timeout: 3_000 });
    expect(cb.onError).not.toHaveBeenCalled();
  });

  it('the 2.1.357 trust screen ("Trust this folder?") is answered the same way, never with /login', async () => {
    // Layout measured 2026-12-25 on the bundled claude 2.1.357 in an untrusted folder.
    const paint = (cursorOnYes: boolean) =>
      '\x1b[2J\x1b[H Trust this folder?\r\n D:\\some\\folder\r\n Files here can run code without asking.\r\n Learn more\r\n\r\n' +
      (cursorOnYes ? '   No, exit\r\n ❯ Yes, I trust this folder\r\n' : ' ❯ No, exit\r\n   Yes, I trust this folder\r\n') +
      '\r\n enter to confirm · esc to cancel\r\n';
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000);
    session.start();

    h.onData!(paint(false));
    await vi.waitFor(() => expect(h.writes.length).toBeGreaterThan(0), { timeout: 3_000 });
    expect(h.writes).toEqual([DOWN]);

    h.onData!(paint(true));
    await vi.waitFor(() => expect(h.writes).toEqual([DOWN, '\r']), { timeout: 3_000 });
    expect(h.writes).not.toContain('/login');
    expect(cb.onError).not.toHaveBeenCalled();
  });

  it('a trust prompt without a "Yes, I trust this folder" row fails the login without pressing Enter', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000);
    session.start();

    h.onData!(
      ' Quick safety check: Is this a project you created or one you trust?\r\n\r\n' +
        ' ❯ No, exit\r\n   Maybe later\r\n\r\n Enter to confirm · Esc to cancel\r\n',
    );

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(cb.onError.mock.calls[0][0]).toMatch(/trust prompt/i);
    expect(cb.onError.mock.calls[0][1]).toBe('trust-prompt'); // RU-06.2 v2 #20
    expect(h.writes).not.toContain('\r');
  });

  it('runs the login PTY in an empty Hammoc-only folder, not the whole temp folder', () => {
    session = new ClaudeLoginSession(callbacks(), 60_000);
    session.start();

    expect(h.spawnCwd).toBe(path.join(home, '.hammoc', 'claude-login'));
    expect(h.spawnCwd).not.toBe(os.tmpdir());
    expect(statSync(h.spawnCwd!).isDirectory()).toBe(true);
  });
});

describe('trustPromptMove', () => {
  const screen = (...options: string[]) =>
    [' Quick safety check: Is this a project you created or one you trust?', '', ...options, '', ' Enter to confirm'].join('\n');

  it('steps toward the "Yes" row from either side and confirms only on it', () => {
    expect(trustPromptMove(screen(' ❯ No, exit', '   Yes, I trust this folder'))).toBe('down');
    expect(trustPromptMove(screen('   Yes, I trust this folder', ' ❯ No, exit'))).toBe('up');
    expect(trustPromptMove(screen('   No, exit', ' ❯ Yes, I trust this folder'))).toBe('confirm');
  });

  it('gives no key when the "Yes" row or the cursor is missing', () => {
    expect(trustPromptMove(screen(' ❯ No, exit', '   Maybe later'))).toBeNull();
    expect(trustPromptMove(screen('   No, exit', '   Yes, I trust this folder'))).toBeNull();
  });
});
