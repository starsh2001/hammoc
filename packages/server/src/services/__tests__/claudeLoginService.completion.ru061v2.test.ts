/**
 * RU-06.1 v2 #16 — an in-app Claude login used to call itself "done" the moment the shared
 * credential's token differed from the one on disk when it started. Others rewrite that file too:
 * a resident engine renewing the same account's token, or a switch planting a stored account's
 * token, during the minutes the user spends in the browser read as "this login finished" — the
 * session closed, and the capture then stored the wrong credential.
 *
 * Owner decision (2026-10-28): completion is the attempt's own success line on the PTY screen; a
 * failure line ends it at once; a credential change completes it only as a safety net, when the new
 * token is another account's than the one logged in before (or nobody was logged in).
 *
 * The session is driven through a fake PTY (the pool is mocked), and the live token is controlled at
 * the credential store, so the code before the fix is exercised by the same steps.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import type { AccountInfo } from '@hammoc/shared';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  liveToken: null as string | null,
  onData: null as ((data: string) => void) | null,
  refresh: (() => Promise.resolve(null)) as () => Promise<unknown>,
}));

vi.mock('../../utils/claudeCredentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/claudeCredentialStore.js')>()),
  readLiveClaudeAccessToken: () => h.liveToken,
}));
vi.mock('../cliSessionPool.js', () => ({
  cliSessionPool: {
    spawnClaude: () => ({
      handle: 'login-pty',
      pty: {
        onData: (fn: (data: string) => void) => { h.onData = fn; },
        onExit: () => {},
        write: () => {},
        kill: () => {},
      },
    }),
    registerDisposer: () => {},
    dispose: () => {},
  },
}));
vi.mock('../accountInfoService.js', () => ({ accountInfoService: { refresh: () => h.refresh() } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { invalidateTokenCache: vi.fn() } }));

import { ClaudeLoginSession, type ClaudeLoginCallbacks, type ClaudeLoginDeps } from '../claudeLoginService.js';

type Lookup = Awaited<ReturnType<ClaudeLoginDeps['lookupOwner']>>;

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

/** Start a session and put it where a submitted code leaves it: the code is in, the watch is on. */
function startSubmitted(owners: Record<string, Lookup | (() => Lookup)>) {
  const cb = callbacks();
  const lookupOwner = vi.fn(async (token: string) => {
    const entry = owners[token];
    if (!entry) return { owner: null, stored: false };
    return typeof entry === 'function' ? entry() : entry;
  });
  const session = new ClaudeLoginSession(cb, 60_000, { readToken: () => h.liveToken, lookupOwner });
  session.start();
  const internals = session as unknown as { phase: string; injectedLogin: boolean; watchCredentials(): void };
  internals.injectedLogin = true;
  internals.phase = 'completing';
  internals.watchCredentials();
  return { cb, session, lookupOwner };
}

const A = { owner: { email: 'a@example.com', accountUuid: 'uuid-a' }, stored: true };
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ClaudeLoginSession — completion is the attempt\'s own signal (RU-06.1 v2 #16)', () => {
  let sessions: ClaudeLoginSession[] = [];
  beforeEach(() => {
    h.liveToken = 'token-a1';
    h.onData = null;
    h.refresh = () => Promise.resolve({ email: 'b@example.com' } as AccountInfo);
    sessions = [];
  });
  afterEach(() => {
    for (const s of sessions) s.dispose();
  });

  it('the resident engine renewing the same account\'s token is not this login finishing', async () => {
    const { cb, session } = startSubmitted({
      'token-a1': A,
      'token-a2': { owner: { email: 'a@example.com', accountUuid: 'uuid-a' }, stored: false },
    });
    sessions.push(session);

    h.liveToken = 'token-a2';
    await settle(1_300);

    expect(cb.onLoginFinished).not.toHaveBeenCalled();
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('a switch planting a stored account\'s token is not this login finishing', async () => {
    const { cb, session } = startSubmitted({
      'token-a1': A,
      'token-c1': { owner: { email: 'c@example.com', accountUuid: 'uuid-c' }, stored: true },
    });
    sessions.push(session);

    h.liveToken = 'token-c1';
    await settle(1_300);

    expect(cb.onLoginFinished).not.toHaveBeenCalled();
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('another account\'s fresh token completes it (the safety net behind the success line)', async () => {
    const { cb, session } = startSubmitted({
      'token-a1': A,
      'token-b1': { owner: { email: 'b@example.com', accountUuid: 'uuid-b' }, stored: false },
    });
    sessions.push(session);

    h.liveToken = 'token-b1';

    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledWith({ email: 'b@example.com' }), { timeout: 3_000 });
    expect(cb.onLoginFinished).toHaveBeenCalledTimes(1);
  });

  it('waits while the new token\'s owner is unknown, and completes once it is learned', async () => {
    let known = false;
    const { cb, session, lookupOwner } = startSubmitted({
      'token-a1': A,
      'token-b1': () => (known ? { owner: { email: 'b@example.com', accountUuid: 'uuid-b' }, stored: false } : { owner: null, stored: false }),
    });
    sessions.push(session);

    h.liveToken = 'token-b1';
    await settle(1_300);
    expect(cb.onComplete).not.toHaveBeenCalled();
    expect(lookupOwner.mock.calls.filter(([t]) => t === 'token-b1').length).toBeGreaterThan(1); // asked again

    known = true;
    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledTimes(1), { timeout: 3_000 });
  });

  it('with nobody logged in before, any new unstored token completes it', async () => {
    h.liveToken = null;
    const { cb, session } = startSubmitted({});
    sessions.push(session);

    h.liveToken = 'token-b1';

    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledTimes(1), { timeout: 3_000 });
  });

  it('the success line on the screen completes it, with the credential unchanged', async () => {
    const { cb, session } = startSubmitted({ 'token-a1': A });
    sessions.push(session);

    // Same-account re-login: the new token's owner equals the old one, so only the line can tell.
    h.onData!('\x1b[32mLogin successful. Press \x1b[1mEnter\x1b[22m to continue…\x1b[39m\r\n');

    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    expect(cb.onError).not.toHaveBeenCalled();
  });

  it('the engine\'s real failure screen (a wrong code) fails it at once instead of waiting for the timeout', async () => {
    const capture = Buffer.from(
      readFileSync(new URL('./fixtures/cli-login-failure.b64.txt', import.meta.url), 'utf8').trim(),
      'base64',
    ).toString('utf8');
    const { cb, session } = startSubmitted({ 'token-a1': A });
    sessions.push(session);

    h.onData!(capture);

    await vi.waitFor(() => expect(cb.onError).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    // The kind travels with the diagnostic so the client words it (RU-06.2 v2 #20).
    expect(cb.onError).toHaveBeenCalledWith('OAuth error: Request failed with status code 400', 'login-rejected');
    expect(cb.onComplete).not.toHaveBeenCalled();
  });
});
