/**
 * RU-06.1 v2 #15 — a login session replaced while its completion was still fetching account info
 * must not call back. The socket handler registers one session per socket id and its completion
 * callback deletes that registration, so a late callback from the replaced session removed the
 * NEW session (its method choice and code submission then went nowhere) and announced the old
 * login's success into the new flow.
 *
 * RU-06.1 verify v2 new-1 — that silence must cover only the report to the client. The login's
 * outcome (the credential is already on disk) still has to run: the socket handler stores it in
 * the account ledger there, and a disconnect or restart during the account-info wait used to skip
 * that capture, so the next switch overwrote the new account's credential.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AccountInfo } from '@hammoc/shared';

vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), exec: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('../accountInfoService.js', () => ({ accountInfoService: { refresh } }));
vi.mock('../rateLimitProbeService.js', () => ({ rateLimitProbeService: { invalidateTokenCache: vi.fn() } }));

import { ClaudeLoginSession, type ClaudeLoginCallbacks } from '../claudeLoginService.js';

function callbacks(): ClaudeLoginCallbacks & {
  onComplete: ReturnType<typeof vi.fn>;
  onLoginFinished: ReturnType<typeof vi.fn>;
} {
  return {
    onMethodPrompt: vi.fn(),
    onUrl: vi.fn(),
    onCodePrompt: vi.fn(),
    onLoginFinished: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  };
}

/** Drive the private completion step the credential watcher triggers. */
const complete = (session: ClaudeLoginSession) => (session as unknown as { complete(): void }).complete();

describe('ClaudeLoginSession — completion after replacement (RU-06.1 v2 #15)', () => {
  let resolveRefresh!: (account: AccountInfo | null) => void;

  beforeEach(() => {
    refresh.mockReset();
    refresh.mockImplementation(() => new Promise<AccountInfo | null>((resolve) => { resolveRefresh = resolve; }));
  });

  it('stays silent when the session was disposed while account info was loading', async () => {
    const cb = callbacks();
    const session = new ClaudeLoginSession(cb);

    complete(session);
    session.dispose(); // a new auth:start on the same socket replaced it
    resolveRefresh({ email: 'old@example.com' } as AccountInfo);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));

    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('still reports completion when nothing replaced it', async () => {
    const cb = callbacks();
    const session = new ClaudeLoginSession(cb);

    complete(session);
    resolveRefresh({ email: 'new@example.com' } as AccountInfo);

    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledTimes(1));
    expect(cb.onComplete).toHaveBeenCalledWith({ email: 'new@example.com' });
  });

  it('still hands the login outcome over when disposed while account info was loading (RU-06.1 verify v2 new-1)', async () => {
    const cb = callbacks();
    const session = new ClaudeLoginSession(cb);

    complete(session);
    session.dispose(); // the socket disconnected (or restarted the login) mid-wait
    resolveRefresh({ email: 'b@example.com' } as AccountInfo);

    await vi.waitFor(() => expect(cb.onLoginFinished).toHaveBeenCalledTimes(1));
    expect(cb.onLoginFinished).toHaveBeenCalledWith({ email: 'b@example.com' });
    await new Promise((r) => setTimeout(r, 0));
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('hands the outcome over even when the account-info fetch fails after disposal (RU-06.1 verify v2 new-1)', async () => {
    refresh.mockImplementation(() => Promise.reject(new Error('timeout')));
    const cb = callbacks();
    const session = new ClaudeLoginSession(cb);

    complete(session);
    session.dispose();

    await vi.waitFor(() => expect(cb.onLoginFinished).toHaveBeenCalledWith(null));
    expect(cb.onComplete).not.toHaveBeenCalled();
  });

  it('reports completion only after the outcome handling finished (ledger before auth:complete)', async () => {
    let finishOutcome!: () => void;
    const cb = callbacks();
    cb.onLoginFinished.mockImplementation(() => new Promise<void>((resolve) => { finishOutcome = resolve; }));
    const session = new ClaudeLoginSession(cb);

    complete(session);
    resolveRefresh({ email: 'b@example.com' } as AccountInfo);
    await vi.waitFor(() => expect(cb.onLoginFinished).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(cb.onComplete).not.toHaveBeenCalled();

    finishOutcome();
    await vi.waitFor(() => expect(cb.onComplete).toHaveBeenCalledWith({ email: 'b@example.com' }));
  });
});
