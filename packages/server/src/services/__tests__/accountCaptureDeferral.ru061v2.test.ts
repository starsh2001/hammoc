/**
 * RU-06.1 v2 #20 — a login capture whose owner lookup fails (429, timeout) used to fall back to
 * the caller-supplied email as the store key. That email passed through identity reconciliation,
 * which hands over the ledger's ACTIVE account's email on exactly the re-login path — so A's
 * real credential was replaced by B's token. Owner decision (2026-10-27): no guessed key; defer,
 * ask again, and tell the user when it finally fails. Real temp `~/.hammoc` + `~/.claude`
 * (os.homedir spied), the same harness as accountStorageService.ru061v2.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import type { AccountsStore, ClaudeOAuthCredential, StoredAccount } from '@hammoc/shared';
import { accountStorageService, type DeferredCaptureOutcome } from '../accountStorageService.js';
import { resetOwnerCache } from '../credentialOwnerService.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const fake = {
      on(ev: string, cb: (a: unknown) => void) {
        if (ev === 'exit') queueMicrotask(() => cb(0));
        return fake;
      },
    };
    return fake;
  }),
}));

vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  const quiet = () => {};
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), info: quiet, warn: quiet }),
  };
});

function makeCredential(overrides: Partial<ClaudeOAuthCredential['claudeAiOauth']> = {}): ClaudeOAuthCredential {
  return {
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-test-token',
      refreshToken: 'sk-ant-ort01-test-refresh',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['user:inference'],
      subscriptionType: 'max',
      ...overrides,
    },
  };
}

const slotFor = (token: string, overrides: Partial<StoredAccount> = {}): StoredAccount => ({
  email: null,
  tier: 'max',
  credential: makeCredential({ accessToken: token, refreshToken: `refresh-${token}` }),
  lastUsedAt: 1,
  ...overrides,
});

const profileBody = (uuid: string, email: string) => JSON.stringify({
  account: { uuid, email },
  organization: { uuid: `org-${uuid}`, name: `${email}'s Organization` },
});

/** Yield to real I/O (fs, the ledger) without advancing the faked timers. */
const settle = async (until: () => boolean) => {
  const deadline = Date.now() + 5_000; // Date is real — only setTimeout/clearTimeout are faked
  while (!until() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(until()).toBe(true);
};

describe('accountStorageService — RU-06.1 v2 #20 deferred login capture', () => {
  let tmpHome: string;
  let profileAnswer: 'refuse' | { uuid: string; email: string };
  let profileCalls: number;
  let outcomes: DeferredCaptureOutcome[];
  let unsubscribe: () => void;
  const storePath = () => path.join(tmpHome, '.hammoc', 'accounts.json');
  const credentialsPath = () => path.join(tmpHome, '.claude', '.credentials.json');

  const writeStoreFile = async (store: AccountsStore) => {
    await fs.mkdir(path.dirname(storePath()), { recursive: true });
    await fs.writeFile(storePath(), JSON.stringify(store, null, 2), 'utf-8');
  };
  const readStoreFile = async (): Promise<AccountsStore> => JSON.parse(await fs.readFile(storePath(), 'utf-8'));
  const writeActiveCredential = async (cred: ClaudeOAuthCredential) => {
    await fs.mkdir(path.dirname(credentialsPath()), { recursive: true });
    await fs.writeFile(credentialsPath(), JSON.stringify(cred, null, 2), 'utf-8');
  };
  /** A stored + active, B stored + inactive — B is re-logging in. */
  const reloginFixture = async () => {
    await writeStoreFile({
      activeKey: 'a@example.com',
      accounts: {
        'a@example.com': slotFor('tok-a', { email: 'a@example.com' }),
        'b@example.com': slotFor('tok-b-old', { email: 'b@example.com' }),
      },
    });
    await writeActiveCredential(makeCredential({ accessToken: 'tok-b-new' }));
  };
  /** Each retry waits out the lookup's failure memo; tests skip that wait by clearing it. */
  const nextRetry = async (expectedCalls: number) => {
    resetOwnerCache();
    await vi.advanceTimersByTimeAsync(61_000);
    await settle(() => profileCalls >= expectedCalls);
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acct-capture-ru061-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    resetOwnerCache();
    accountStorageService.cancelDeferredCapture();
    profileAnswer = 'refuse';
    profileCalls = 0;
    outcomes = [];
    unsubscribe = accountStorageService.onDeferredCaptureSettled((o) => outcomes.push(o));
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!url.includes('/api/oauth/profile')) return Promise.reject(new Error(`unexpected fetch: ${url}`));
      profileCalls++;
      return Promise.resolve(profileAnswer === 'refuse'
        ? new Response('{"error":"rate_limited"}', { status: 429 })
        : new Response(profileBody(profileAnswer.uuid, profileAnswer.email), { status: 200 }));
    });
  });

  afterEach(async () => {
    unsubscribe();
    accountStorageService.cancelDeferredCapture();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetOwnerCache();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('does not write the new token into the handed-in (other) account\'s slot when the lookup fails', async () => {
    await reloginFixture();
    const before = await readStoreFile();

    // Reconciliation handed over A's email for B's re-login.
    const result = await accountStorageService.captureActiveCredential('a@example.com');

    expect(result).toBeNull();
    expect(await readStoreFile()).toEqual(before);
  });

  it('saves under the verified owner once a later lookup answers, and reports it', async () => {
    await reloginFixture();
    await accountStorageService.captureActiveCredential('a@example.com');

    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    await nextRetry(2);
    await settle(() => outcomes.length === 1);

    expect(outcomes[0]).toMatchObject({ saved: true, key: 'b@example.com' });
    const store = await readStoreFile();
    expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
    expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-new');
    expect(store.activeKey).toBe('b@example.com');
  });

  it('gives up after the retries and reports it, storing nothing', async () => {
    await reloginFixture();
    const before = await readStoreFile();
    await accountStorageService.captureActiveCredential('a@example.com');

    await nextRetry(2);
    await nextRetry(3);
    expect(outcomes).toEqual([]);
    await nextRetry(4);
    await settle(() => outcomes.length === 1);

    expect(outcomes[0]).toEqual({ saved: false, reason: 'unverified' });
    expect(await readStoreFile()).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  // verify6 new-3: a live token no slot holds is indistinguishable from the deferred login's own
  // renewed token, so it is captured — under its looked-up owner, never in another slot.
  it('a retry that finds an unstored credential live captures it under its looked-up owner', async () => {
    await reloginFixture();
    await accountStorageService.captureActiveCredential('a@example.com');

    // Meanwhile the live credential became some other token (an external `claude /login`).
    await writeActiveCredential(makeCredential({ accessToken: 'tok-other' }));
    profileAnswer = { uuid: 'uuid-other', email: 'other@example.com' };
    resetOwnerCache();
    await vi.advanceTimersByTimeAsync(61_000);
    await settle(() => outcomes.length === 1);

    expect(outcomes[0]).toMatchObject({ saved: true, key: 'other@example.com', active: true });
    const store = await readStoreFile();
    expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
    expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-old');
    expect(store.accounts['other@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-other');
  });

  it('a retry that finds another stored account live does not capture it in place of the deferred one', async () => {
    await reloginFixture();
    await accountStorageService.captureActiveCredential('a@example.com');
    // A switch back to A: its stored credential is live again.
    await writeActiveCredential(makeCredential({ accessToken: 'tok-a' }));
    const before = await readStoreFile();

    resetOwnerCache();
    await vi.advanceTimersByTimeAsync(61_000);
    await settle(() => outcomes.length === 1);

    // verify5 new-2: the deferred login is gone and nothing stored it — only a new login can.
    expect(outcomes[0]).toEqual({ saved: false, reason: 'gone' });
    expect(await readStoreFile()).toEqual(before);
  });

  /** Defer the B re-login capture and let all three retries fail. */
  const giveUp = async () => {
    await reloginFixture();
    await accountStorageService.captureActiveCredential('a@example.com');
    await nextRetry(2);
    await nextRetry(3);
    await nextRetry(4);
    await settle(() => outcomes.length === 1);
    expect(outcomes[0]).toEqual({ saved: false, reason: 'unverified' });
    outcomes.length = 0;
  };

  it('"try again" captures afresh and reports an immediate success', async () => {
    await giveUp();

    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    resetOwnerCache();
    await accountStorageService.retryLoginCapture();

    expect(outcomes).toEqual([expect.objectContaining({ saved: true, key: 'b@example.com', active: true })]);
    expect((await readStoreFile()).accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-new');
  });

  // verify5 new-2 (b): the notice was about B; "try again" after the login changed must not
  // save the now-live C and report the failed B as saved.
  it('"try again" after the login changed does not capture the new live credential in its place', async () => {
    await giveUp();
    // The user moved to C, which is already stored (a local verdict would save it instantly).
    const store = await readStoreFile();
    store.accounts['c@example.com'] = slotFor('tok-c', { email: 'c@example.com' });
    store.activeKey = 'c@example.com';
    await writeStoreFile(store);
    await writeActiveCredential(makeCredential({ accessToken: 'tok-c' }));
    const before = await readStoreFile();

    profileAnswer = { uuid: 'uuid-c', email: 'c@example.com' };
    resetOwnerCache();
    await accountStorageService.retryLoginCapture();

    expect(outcomes).toEqual([{ saved: false, reason: 'gone' }]);
    expect(await readStoreFile()).toEqual(before);
  });

  it('"try again" with nothing to retry (a newer login superseded it) captures nothing', async () => {
    await giveUp();
    // A newer login that captured at once clears the old notice's credential.
    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    resetOwnerCache();
    await accountStorageService.captureActiveCredential(null);
    const before = await readStoreFile();

    await accountStorageService.retryLoginCapture();

    expect(outcomes).toEqual([{ saved: false, reason: 'gone' }]);
    expect(await readStoreFile()).toEqual(before);
  });

  // verify6 new-3 (a): a second "try again" (another device's notice) while the first one's
  // retries are still running must not cancel them and announce the login gone.
  it('a second "try again" leaves the running retry in place, which still saves the login', async () => {
    await giveUp();
    resetOwnerCache();
    await accountStorageService.retryLoginCapture(); // the lookup still fails — a new round starts
    expect(profileCalls).toBe(5);
    await accountStorageService.retryLoginCapture();
    expect(outcomes).toEqual([]);

    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    await nextRetry(6);
    await settle(() => outcomes.length === 1);

    expect(outcomes[0]).toMatchObject({ saved: true, key: 'b@example.com', active: true });
    expect((await readStoreFile()).accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-new');
  });

  // verify6 new-3 (b): the remembered fingerprint lives in memory only — after a restart the
  // still-live login is retried, not declared gone.
  it('"try again" after a restart forgot the failed credential still saves the live login', async () => {
    await giveUp();
    Reflect.set(accountStorageService, 'unsavedCapture', null); // what a server restart leaves

    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    resetOwnerCache();
    await accountStorageService.retryLoginCapture();

    expect(outcomes).toEqual([expect.objectContaining({ saved: true, key: 'b@example.com', active: true })]);
    expect((await readStoreFile()).accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-new');
  });

  // verify6 new-3 (c): the engine renewed the same login's access token while the notice waited.
  it('"try again" after the access token was renewed saves the renewed credential', async () => {
    await giveUp();
    await writeActiveCredential(makeCredential({ accessToken: 'tok-b-rotated' }));

    profileAnswer = { uuid: 'uuid-b', email: 'b@example.com' };
    resetOwnerCache();
    await accountStorageService.retryLoginCapture();

    expect(outcomes).toEqual([expect.objectContaining({ saved: true, key: 'b@example.com', active: true })]);
    const store = await readStoreFile();
    expect(store.accounts['b@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-b-rotated');
    expect(store.accounts['a@example.com'].credential.claudeAiOauth.accessToken).toBe('tok-a');
  });

  // verify5 new-2 (a): another path (a switch's re-snapshot) stored the deferred credential after
  // it stopped being live — that is a save, not a failure, and not a switch to it.
  it('a deferred credential another path stored meanwhile is reported saved, not active', async () => {
    await reloginFixture();
    await accountStorageService.captureActiveCredential('a@example.com');

    // A switch to C: its re-snapshot learned B's owner and stored tok-b-new in B's slot.
    const store = await readStoreFile();
    store.accounts['b@example.com'] = slotFor('tok-b-new', { email: 'b@example.com' });
    store.accounts['c@example.com'] = slotFor('tok-c', { email: 'c@example.com' });
    store.activeKey = 'c@example.com';
    await writeStoreFile(store);
    await writeActiveCredential(makeCredential({ accessToken: 'tok-c' }));
    const before = await readStoreFile();

    resetOwnerCache();
    await vi.advanceTimersByTimeAsync(61_000);
    await settle(() => outcomes.length === 1);

    expect(outcomes[0]).toMatchObject({ saved: true, key: 'b@example.com', active: false });
    expect(await readStoreFile()).toEqual(before);
  });

  it('a first login with a failed lookup is deferred too, then keyed by the verified owner', async () => {
    await writeActiveCredential(makeCredential({ accessToken: 'tok-first' }));

    expect(await accountStorageService.captureActiveCredential('guess@example.com')).toBeNull();
    profileAnswer = { uuid: 'uuid-first', email: 'first@example.com' };
    await nextRetry(2);
    await settle(() => outcomes.length === 1);

    const store = await readStoreFile();
    expect(Object.keys(store.accounts)).toEqual(['first@example.com']);
    expect(store.accounts['first@example.com'].verifiedOwner?.accountUuid).toBe('uuid-first');
  });
});
