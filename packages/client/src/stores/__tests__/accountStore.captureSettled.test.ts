/**
 * RU-06.1 v2 #20 — a login whose owner lookup failed is no longer stored under a guessed key;
 * the server retries in the background and announces the outcome on `account:capture-settled`.
 * A give-up must reach the user (the login stays, but the account is missing from the list)
 * with a way to try again.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { toast } from 'sonner';
import i18n from '../../i18n';
import { useAccountStore } from '../accountStore';

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));

vi.mock('../../services/api/accountsApi', () => ({
  accountsApi: { list: vi.fn(), switch: vi.fn(), remove: vi.fn(), reconcile: vi.fn() },
}));
vi.mock('../../services/api/account', () => ({
  accountApi: {
    get: vi.fn(async () => ({ account: null, fetchedAt: null })),
    getUsage: vi.fn(async () => ({ rateLimit: null, throttledUntil: null })),
  },
}));

const socketHandlers: Record<string, (arg: unknown) => void> = {};
const mockEmit = vi.fn();
vi.mock('../../services/socket', () => ({
  getSocket: () => ({
    on: (ev: string, cb: (arg: unknown) => void) => { socketHandlers[ev] = cb; },
    off: (ev: string) => { delete socketHandlers[ev]; },
    emit: mockEmit,
  }),
}));

describe('accountStore — RU-06.1 v2 #20 account:capture-settled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('a give-up shows a lasting error notice whose action asks the server to try again', () => {
    const unsubscribe = useAccountStore.getState().subscribe();
    expect(socketHandlers['account:capture-settled']).toBeTypeOf('function');

    socketHandlers['account:capture-settled']({ saved: false });

    expect(toast.error).toHaveBeenCalledTimes(1);
    const options = vi.mocked(toast.error).mock.calls[0][1] as {
      duration: number;
      action: { label: string; onClick: () => void };
    };
    expect(options.duration).toBe(Infinity);
    options.action.onClick();
    expect(mockEmit).toHaveBeenCalledWith('account:capture-retry');

    unsubscribe();
    expect(socketHandlers['account:capture-settled']).toBeUndefined();
  });

  it('a deferred save clears the notice and confirms', () => {
    const unsubscribe = useAccountStore.getState().subscribe();

    socketHandlers['account:capture-settled']({ saved: true });

    expect(toast.dismiss).toHaveBeenCalledWith('account-capture-failed');
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    unsubscribe();
  });

  // verify5 new-2 (a): the notice describes the login that was live when it appeared. A re-login
  // (captured at once), a switch or a logout replaces that login — the notice must not linger
  // saying the account is missing from a list that now has it.
  it.each(['account:switched', 'account:logged-out'])('%s clears the "not saved" notice', (event) => {
    const unsubscribe = useAccountStore.getState().subscribe();
    socketHandlers['account:capture-settled']({ saved: false, reason: 'unverified' });
    vi.mocked(toast.dismiss).mockClear();

    socketHandlers[event]({ key: 'b@example.com', email: 'b@example.com', tier: 'max' });

    expect(toast.dismiss).toHaveBeenCalledWith('account-capture-failed');
    unsubscribe();
  });

  // verify5 new-2 (b): a give-up whose login is no longer live cannot be retried — offering
  // "try again" would retry something that no longer exists.
  it('a give-up whose login is gone says to log in again and offers no retry', () => {
    const unsubscribe = useAccountStore.getState().subscribe();

    socketHandlers['account:capture-settled']({ saved: false, reason: 'gone' });

    expect(toast.error).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(toast.error).mock.calls[0] as [string, { id: string; action?: unknown }];
    expect(message).toBe(i18n.t('account.multiAccount.captureGone', { ns: 'settings' }));
    expect(message).not.toBe(i18n.t('account.multiAccount.captureFailed', { ns: 'settings' }));
    expect(options.id).toBe('account-capture-failed');
    expect(options.action).toBeUndefined();
    unsubscribe();
  });
});
