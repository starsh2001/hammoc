/**
 * RU-06.1 v2 verify17 new-A (verdict #29) — a home without the engine's first-run mark
 * (`hasCompletedOnboarding` in `~/.claude.json`: a PC that never ran the CLI, or one after the
 * CLI's own logout) opened the login PTY on the first-run theme picker. The boot check took its
 * `❯` for the input box and typed `/login` + Enter: Enter confirmed a theme and the onboarding
 * moved on to its own login menu, which has no "Esc to cancel" footer, so the menu was never
 * recognized and the login sat for 5 minutes before a bare "timeout".
 *
 * The screens are replayed from a real capture: the bundled engine (2.1.322) in an isolated temp
 * home holding only `{}`, the same `/login` + Enter the session typed, no account
 * (`cli-login-onboarding-theme.b64.txt` = the theme picker, `cli-login-onboarding-menu.b64.txt` =
 * what followed). The normal path is replayed from `cli-login-failure.b64.txt`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));

const h = vi.hoisted(() => ({
  onData: null as ((data: string) => void) | null,
  writes: [] as string[],
  disposer: null as (() => void) | null,
  warn: [] as string[],
}));

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: (msg: string) => { h.warn.push(msg); },
    error: vi.fn(),
    verbose: vi.fn(),
  }),
}));
vi.mock('../../utils/claudeCredentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/claudeCredentialStore.js')>()),
  readLiveClaudeAccessToken: () => null,
}));
vi.mock('../cliSessionPool.js', () => ({
  cliSessionPool: {
    spawnClaude: () => ({
      handle: 'login-pty',
      pty: {
        onData: (fn: (data: string) => void) => { h.onData = fn; },
        onExit: () => {},
        write: (data: string) => { h.writes.push(data); },
        kill: () => {},
      },
    }),
    registerDisposer: (_handle: string, fn: () => void) => { h.disposer = fn; },
    dispose: () => h.disposer?.(),
  },
}));
vi.mock('../accountInfoService.js', () => ({ accountInfoService: { refresh: () => Promise.resolve(null) } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { invalidateTokenCache: vi.fn() } }));

import { ClaudeLoginSession, type ClaudeLoginCallbacks } from '../claudeLoginService.js';
import { createCliScreenModel } from '../cliScreenModel.js';
import { classifyPreInjectScreen } from '../cliModalDetect.js';

const decode = (name: string) =>
  Buffer.from(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trim(), 'base64').toString('utf8');

const THEME = decode('cli-login-onboarding-theme.b64.txt');
const ONBOARDING_MENU = decode('cli-login-onboarding-menu.b64.txt');

// Normal path (onboarding mark present): trust prompt → REPL input box → menu → code prompt.
const NORMAL = decode('cli-login-failure.b64.txt');
const MOVED = NORMAL.indexOf('\x1b[14;2H');
const REPL = NORMAL.indexOf('\x1b[H\x1b[K\r\n', MOVED);
// The idle input box ends where the engine echoes the typed `/login` (later frames answer keys).
const LOGIN_ECHO = NORMAL.indexOf('/login', REPL);
const MENU_AT = NORMAL.indexOf('Select login method');
const MENU_END = NORMAL.indexOf('Esc to cancel', MENU_AT) + 'Esc to cancel'.length;
// The code prompt stays up until the engine answers the (wrong) code the probe submitted.
const CODE_END = NORMAL.indexOf('OAuth error');

const DEADLINES = { methodPromptMs: 1_500, codePromptMs: 1_500 };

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ClaudeLoginSession — first-run onboarding screens (RU-06.1 v2 verify17 new-A)', () => {
  let home: string;
  let session: ClaudeLoginSession | null = null;

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'hammoc-login-onboarding-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    h.onData = null;
    h.writes = [];
    h.disposer = null;
    h.warn = [];
  });

  afterEach(() => {
    session?.dispose();
    session = null;
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it('fixtures are the real screens', async () => {
    const render = async (raw: string) => {
      const screen = createCliScreenModel();
      screen.write(raw);
      await screen.flush();
      const grid = screen.readGrid();
      screen.dispose();
      return grid;
    };
    const theme = await render(THEME);
    expect(theme.join('\n')).toContain('Choose the text style that looks best with your terminal');
    expect(classifyPreInjectScreen(theme)).toBe('unknown');
    const menu = (await render(THEME + ONBOARDING_MENU)).join('\n');
    expect(menu).toContain('Select login method:');
    expect(menu).not.toMatch(/Esc\b.{0,16}\bcancel/i);
    // The idle REPL input box of the normal path is what the gate lets through.
    expect(classifyPreInjectScreen(await render(NORMAL.slice(0, LOGIN_ECHO)))).toBe('input-box');
  });

  it('types nothing into the theme picker and fails fast with the screen in the log', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000, undefined, DEADLINES);
    session.start();

    h.onData!(THEME);
    await sleep(900); // past the boot settle: the old check typed `/login` here
    expect(h.writes).toEqual([]);

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(cb.onError.mock.calls[0][1]).toBe('unexpected-screen');
    expect(h.writes).toEqual([]);
    expect(h.warn.join('\n')).toContain('Choose the text style that looks best with your terminal');
  });

  it('the onboarding login menu (no cancel footer) also ends at the deadline, not the 5-minute timeout', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000, undefined, DEADLINES);
    session.start();

    h.onData!(THEME + ONBOARDING_MENU);

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(cb.onError.mock.calls[0][1]).toBe('unexpected-screen');
    expect(cb.onMethodPrompt).not.toHaveBeenCalled();
    expect(h.warn.join('\n')).toContain('Select login method');
  });

  it('a picked method whose code prompt never appears fails at its own deadline', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000, undefined, DEADLINES);
    session.start();

    h.onData!(NORMAL.slice(REPL, LOGIN_ECHO));
    await vi.waitFor(() => expect(h.writes).toContain('/login'), { timeout: 3_000 });
    h.onData!(NORMAL.slice(LOGIN_ECHO, MENU_END));
    await vi.waitFor(() => expect(cb.onMethodPrompt).toHaveBeenCalledTimes(1), { timeout: 3_000 });

    // The menu is the user's (client's) step — no deadline while it waits for the choice.
    await sleep(DEADLINES.methodPromptMs + 300);
    expect(cb.onError).not.toHaveBeenCalled();

    session.selectMethod(1);
    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(cb.onError.mock.calls[0][1]).toBe('unexpected-screen');
  });

  it('the normal boot still reaches the code prompt and outlives both deadlines', async () => {
    const cb = callbacks();
    session = new ClaudeLoginSession(cb, 60_000, undefined, DEADLINES);
    session.start();

    h.onData!(NORMAL.slice(REPL, LOGIN_ECHO));
    await vi.waitFor(() => expect(h.writes).toContain('/login'), { timeout: 3_000 });
    h.onData!(NORMAL.slice(LOGIN_ECHO, MENU_END));
    await vi.waitFor(() => expect(cb.onMethodPrompt).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    session.selectMethod(1);
    h.onData!(NORMAL.slice(MENU_END, CODE_END));
    await vi.waitFor(() => expect(cb.onCodePrompt).toHaveBeenCalledTimes(1), { timeout: 3_000 });

    // The user's paste step keeps the overall timeout only.
    await sleep(DEADLINES.codePromptMs + 300);
    expect(cb.onError).not.toHaveBeenCalled();
  });
});
