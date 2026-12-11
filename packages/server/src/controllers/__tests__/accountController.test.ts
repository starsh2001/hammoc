/**
 * accountController.switchAccount broadcast tests (Story 44.4 Task 6.3)
 *
 * A switch swaps the credential file, so besides the identity broadcast
 * (account:switched, BS-8) it must fire the availability channel
 * (claude:status-changed) — the gate consumers' refetch trigger. The two
 * channels stay separate by design (SM Decision 3).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const ioEmit = vi.fn();
const getIOMock = vi.fn(() => ({ emit: ioEmit }));

const recycleResidentEnginesMock = vi.fn().mockResolvedValue({ recycled: [], skipped: [] });
const countResidentEnginesMock = vi.fn(() => ({ total: 0, busy: 0 }));

vi.mock('../../handlers/websocket.js', () => ({
  getIO: () => getIOMock(),
  recycleResidentEnginesForCredentialChange: () => recycleResidentEnginesMock(),
  countResidentEnginesForCredentialChange: () => countResidentEnginesMock(),
}));

vi.mock('../../services/accountStorageService.js', () => ({
  accountStorageService: {
    switchAccount: vi.fn(),
    removeAccount: vi.fn(),
    listAccounts: vi.fn(),
    getActiveKey: vi.fn(),
    backfillActiveEmail: vi.fn().mockResolvedValue(undefined),
    verifyStoreIntegrity: vi.fn().mockResolvedValue({ state: 'clean' }),
    getLastDriftConclusion: vi.fn(() => null),
  },
}));

vi.mock('../../services/accountInfoService.js', () => ({
  accountInfoService: {
    setActiveAccount: vi.fn(),
    getCached: vi.fn().mockReturnValue({ account: null }),
    clear: vi.fn(),
  },
}));

vi.mock('../../services/rateLimitProbeService.js', () => ({
  rateLimitProbeService: {
    invalidateTokenCache: vi.fn(),
    probeAndBroadcast: vi.fn().mockResolvedValue(undefined),
  },
}));

const onAccountSwitchedMock = vi.fn().mockResolvedValue(0);
vi.mock('../../services/limitAutoResumeService.js', () => ({
  limitAutoResumeService: { onAccountSwitched: () => onAccountSwitchedMock() },
}));

import { switchAccount, listAccounts, reconcileAccounts, removeAccount } from '../accountController.js';
import { accountStorageService } from '../../services/accountStorageService.js';
import { accountInfoService } from '../../services/accountInfoService.js';
import { rateLimitProbeService } from '../../services/rateLimitProbeService.js';
import type { AccountDriftEvent } from '@hammoc/shared';

function buildRes(): Response & { body?: unknown; statusCode?: number } {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { body?: unknown; statusCode?: number };
}

describe('switchAccount (Story 44.4 availability broadcast)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recycleResidentEnginesMock.mockResolvedValue({ recycled: [], skipped: [] });
    // Default: nothing resident, so the BS-18 engine gate lets every pre-existing case through
    // exactly as before it existed.
    countResidentEnginesMock.mockReturnValue({ total: 0, busy: 0 });
    getIOMock.mockImplementation(() => ({ emit: ioEmit }));
    vi.mocked(accountStorageService.switchAccount).mockResolvedValue({
      switched: true,
      account: { key: 'account:a', email: 'a@example.com', tier: 'max' },
      reauthRequired: false,
    } as never);
    vi.mocked(accountStorageService.listAccounts).mockResolvedValue([
      { key: 'account:a', email: 'a@example.com', tier: 'max' },
    ] as never);
  });

  it('emits claude:status-changed alongside account:switched on a successful switch', async () => {
    const req = { body: { key: 'account:a' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.body).toMatchObject({ success: true, activeKey: 'account:a' });
    const events = ioEmit.mock.calls.map((c) => c[0]);
    expect(events).toContain('account:switched');
    expect(events).toContain('claude:status-changed');
    // Identity payload untouched (SM Decision 3); availability event is payload-free.
    const availabilityCall = ioEmit.mock.calls.find((c) => c[0] === 'claude:status-changed');
    expect(availabilityCall).toHaveLength(1);
  });

  it('recycles resident engines so the new credential reaches already-open sessions', async () => {
    // A resident engine holds the PREVIOUS account's token in process memory and only re-reads
    // the credential file when that token needs renewing, so without this the switch never
    // reaches an open session.
    const req = { body: { key: 'account:a' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(recycleResidentEnginesMock).toHaveBeenCalledOnce();
    expect(res.body).toMatchObject({ success: true });
  });

  it('fires pending limit auto-resume reservations, after the engine recycle', async () => {
    // Usage limits are per account: a reservation waiting out the previous account's reset has
    // nothing left to wait for. It must fire only after the recycle, or the resumed turn could
    // start on an idle engine still holding the previous account's token.
    const res = buildRes();

    await switchAccount({ body: { key: 'account:a' } } as unknown as Request, res);

    expect(onAccountSwitchedMock).toHaveBeenCalledOnce();
    expect(recycleResidentEnginesMock.mock.invocationCallOrder[0])
      .toBeLessThan(onAccountSwitchedMock.mock.invocationCallOrder[0]);
  });

  it('still answers success when firing the reservations fails — the switch already happened', async () => {
    onAccountSwitchedMock.mockRejectedValueOnce(new Error('ledger unreadable'));
    const res = buildRes();

    await switchAccount({ body: { key: 'account:a' } } as unknown as Request, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true });
  });

  it('returns 409 without touching engines or emitting when the switch is refused for re-login', async () => {
    // The target's refresh chain is dead: activating it would put an unrenewable token on disk
    // and every live turn would die at its next renewal.
    vi.mocked(accountStorageService.switchAccount).mockResolvedValue({
      switched: false,
      reason: 'reauth-required',
    } as never);
    const req = { body: { key: 'account:stale' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: { code: 'ACCOUNT_REAUTH_REQUIRED' } });
    expect(recycleResidentEnginesMock).not.toHaveBeenCalled();
    expect(ioEmit).not.toHaveBeenCalled();
    // The usage probe is left completely alone: its cached token still belongs to the account
    // that is (correctly) still active…
    expect(rateLimitProbeService.invalidateTokenCache).not.toHaveBeenCalled();
    // …and no request goes out for it. This is the assertion the 429 budget rests on — the
    // usage endpoint throttles small bursts hard, and a refused switch has no new usage to read.
    expect(rateLimitProbeService.probeAndBroadcast).not.toHaveBeenCalled();
    // The limited account is still the active one, so its auto-resume reservations keep waiting.
    expect(onAccountSwitchedMock).not.toHaveBeenCalled();
  });

  it('returns 409 with a distinct code, and no side effects, when the slot is credential-suspect', async () => {
    // A slot the integrity check found holding another account's credential. Activating it
    // would authenticate as the wrong account, so the switch is refused — with its OWN code, so
    // the client can say that a re-login is the only repair instead of opening a login flow
    // that would sign in over the account the user was trying to reach.
    vi.mocked(accountStorageService.switchAccount).mockResolvedValue({
      switched: false,
      reason: 'credential-suspect',
    } as never);
    const req = { body: { key: 'account:tainted' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: { code: 'ACCOUNT_CREDENTIAL_SUSPECT' } });
    // All four side effects observable at this layer stay unfired. (The other two — the
    // credential file swap and the CLI identity swap — happen inside the storage service, which
    // this suite replaces with a mock, so they are asserted in that service's own suite.)
    expect(recycleResidentEnginesMock).not.toHaveBeenCalled();
    expect(rateLimitProbeService.invalidateTokenCache).not.toHaveBeenCalled();
    expect(rateLimitProbeService.probeAndBroadcast).not.toHaveBeenCalled();
    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('still succeeds over REST when io is not initialized (try/catch idiom)', async () => {
    getIOMock.mockImplementation(() => {
      throw new Error('io not initialized');
    });
    const req = { body: { key: 'account:a' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.body).toMatchObject({ success: true });
  });

  it('does not emit anything when the account is not found', async () => {
    vi.mocked(accountStorageService.switchAccount).mockResolvedValue({ switched: false } as never);
    const req = { body: { key: 'account:missing' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.statusCode).toBe(404);
    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('answers 500 instead of hanging when the storage switch throws (RU-06.1 v2 #8)', async () => {
    // Express 4 drops an async handler's rejection: without this the request got no response.
    vi.mocked(accountStorageService.switchAccount).mockRejectedValue(new Error('Lock file is already being held'));
    const req = { body: { key: 'account:a' } } as unknown as Request;
    const res = buildRes();

    await expect(switchAccount(req, res)).resolves.toBeUndefined();

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: { code: 'ACCOUNT_SWITCH_FAILED' } });
    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('answers 500 when removing an account throws (RU-06.1 v2 #8)', async () => {
    vi.mocked(accountStorageService.removeAccount).mockRejectedValue(new Error('ENOSPC'));
    const req = { params: { key: 'b@example.com' } } as unknown as Request;
    const res = buildRes();

    await removeAccount(req, res);

    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: { code: 'ACCOUNT_REMOVE_FAILED' } });
  });

  it('lets only the switch that took effect last publish its identity (RU-06.1 v2 #14)', async () => {
    // B's storage switch lands first, C's second — but B's engine recycle is the slow one, so
    // B resumes after C has published. B must not overwrite C's identity cache or broadcast.
    const account = (k: string) => ({ key: k, email: `${k}@example.com`, tier: 'max' });
    vi.mocked(accountStorageService.switchAccount)
      .mockResolvedValueOnce({ switched: true, account: account('b'), reauthRequired: false } as never)
      .mockResolvedValueOnce({ switched: true, account: account('c'), reauthRequired: false } as never);
    vi.mocked(accountStorageService.getActiveKey).mockResolvedValue('c');
    vi.mocked(accountStorageService.listAccounts).mockResolvedValue([account('b'), account('c')] as never);
    let releaseB!: () => void;
    recycleResidentEnginesMock
      .mockImplementationOnce(() => new Promise((resolve) => { releaseB = () => resolve({ recycled: [], skipped: [] }); }))
      .mockResolvedValueOnce({ recycled: [], skipped: [] });
    const resB = buildRes();
    const resC = buildRes();

    const switchB = switchAccount({ body: { key: 'b' } } as unknown as Request, resB);
    await vi.waitFor(() => expect(recycleResidentEnginesMock).toHaveBeenCalledTimes(1));
    await switchAccount({ body: { key: 'c' } } as unknown as Request, resC);
    releaseB();
    await switchB;

    const identities = vi.mocked(accountInfoService.setActiveAccount).mock.calls.map((c) => c[0].email);
    expect(identities).toEqual(['c@example.com']);
    const broadcasts = ioEmit.mock.calls.filter((c) => c[0] === 'account:switched').map((c) => c[1].key);
    expect(broadcasts).toEqual(['c']);
    // B's own response reports what is actually active now.
    expect(resB.body).toMatchObject({ success: true, activeKey: 'c' });
  });
});

// ── Story BS-18 ──

describe('switchAccount — resident engine gate (BS-18 AC9/AC10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recycleResidentEnginesMock.mockResolvedValue({ recycled: [], skipped: [] });
    countResidentEnginesMock.mockReturnValue({ total: 0, busy: 0 });
    getIOMock.mockImplementation(() => ({ emit: ioEmit }));
    vi.mocked(accountStorageService.switchAccount).mockResolvedValue({
      switched: true,
      account: { key: 'account:a', email: 'a@example.com', tier: 'max' },
      reauthRequired: false,
    } as never);
    vi.mocked(accountStorageService.listAccounts).mockResolvedValue([
      { key: 'account:a', email: 'a@example.com', tier: 'max' },
    ] as never);
  });

  it('refuses with 409 + both counts, and does absolutely nothing else', async () => {
    // The refusal has to be free of side effects, or "the user cancelled" would already have
    // swapped the credential — which is the drift this whole story is about.
    countResidentEnginesMock.mockReturnValue({ total: 3, busy: 1 });
    const req = { body: { key: 'account:a' } } as unknown as Request;
    const res = buildRes();

    await switchAccount(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      error: { code: 'ACCOUNT_ENGINES_ALIVE', details: { liveEngines: 3, busyEngines: 1 } },
    });
    expect(accountStorageService.switchAccount).not.toHaveBeenCalled();
    expect(recycleResidentEnginesMock).not.toHaveBeenCalled();
    expect(rateLimitProbeService.invalidateTokenCache).not.toHaveBeenCalled();
    expect(rateLimitProbeService.probeAndBroadcast).not.toHaveBeenCalled();
    expect(onAccountSwitchedMock).not.toHaveBeenCalled();
    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('still gates when nothing is busy, and reports busyEngines as 0 rather than omitting it', async () => {
    // The gate trips on the TOTAL — idle engines are recycled cleanly but their sessions do
    // restart, which is worth saying. The dialog then drops its "and these survive" line, and it
    // can only do that if zero arrives as a number instead of as a missing field.
    countResidentEnginesMock.mockReturnValue({ total: 2, busy: 0 });
    const res = buildRes();

    await switchAccount({ body: { key: 'account:a' } } as unknown as Request, res);

    expect(res.statusCode).toBe(409);
    const body = res.body as { error: { details: { liveEngines: number; busyEngines: number } } };
    expect(body.error.details.liveEngines).toBe(2);
    expect(body.error.details.busyEngines).toBe(0);
  });

  it('proceeds on the re-sent request and reports how many engines survived the recycle', async () => {
    countResidentEnginesMock.mockReturnValue({ total: 3, busy: 1 });
    recycleResidentEnginesMock.mockResolvedValue({ recycled: ['s1', 's2'], skipped: ['s3'] });
    const res = buildRes();

    await switchAccount(
      { body: { key: 'account:a', confirmEngineTeardown: true } } as unknown as Request,
      res,
    );

    expect(res.body).toMatchObject({ success: true, busyEngines: 1 });
    expect(recycleResidentEnginesMock).toHaveBeenCalledOnce();
  });

  it('switches immediately with no engines resident (unchanged UX)', async () => {
    const res = buildRes();

    await switchAccount({ body: { key: 'account:a' } } as unknown as Request, res);

    expect(res.body).toMatchObject({ success: true });
    expect(accountStorageService.switchAccount).toHaveBeenCalledWith('account:a');
  });
});

describe('account list + reconcile drift wiring (BS-18 AC13d / AC5)', () => {
  const drift: AccountDriftEvent = {
    actualKey: 'a@example.com',
    actualEmail: 'a@example.com',
    ledgerKey: 'b@example.com',
    ledgerEmail: 'b@example.com',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getIOMock.mockImplementation(() => ({ emit: ioEmit }));
    vi.mocked(accountStorageService.listAccounts).mockResolvedValue([] as never);
    vi.mocked(accountStorageService.getActiveKey).mockResolvedValue('b@example.com' as never);
    vi.mocked(accountStorageService.getLastDriftConclusion).mockReturnValue(null as never);
    vi.mocked(accountStorageService.verifyStoreIntegrity).mockResolvedValue({ state: 'clean' } as never);
  });

  it('carries the stored conclusion on the list response when there is one', async () => {
    vi.mocked(accountStorageService.getLastDriftConclusion).mockReturnValue(drift as never);
    const res = buildRes();

    await listAccounts({} as unknown as Request, res);

    expect(res.body).toMatchObject({ drift });
  });

  it('omits the field entirely when there is no drift (older clients keep working)', async () => {
    const res = buildRes();

    await listAccounts({} as unknown as Request, res);

    expect(res.body).not.toHaveProperty('drift');
  });

  it('reconcile re-runs the check in WAITING mode and answers in the list response shape', async () => {
    // Waiting is the point: the list path's non-blocking call is exactly what leaves the state
    // unrepaired, so a button wired to it would sometimes do nothing at all.
    vi.mocked(accountStorageService.getLastDriftConclusion).mockReturnValue(drift as never);
    const res = buildRes();

    await reconcileAccounts({} as unknown as Request, res);

    expect(accountStorageService.verifyStoreIntegrity).toHaveBeenCalledWith({
      allowNetwork: false,
      wait: true,
    });
    // Same shape as a list read, so the client absorbs it with one rule and needs no re-fetch.
    expect(res.body).toMatchObject({ accounts: [], activeKey: 'b@example.com', drift });
  });

  it('reconcile broadcasts nothing itself — announcing stays with the poll tick (AC13e)', async () => {
    // Two emitters would mean two owners of "what did we last announce", which is the split the
    // tick's comparison depends on. The repairing tab sees it in this response; other tabs learn
    // on the next tick.
    const res = buildRes();

    await reconcileAccounts({} as unknown as Request, res);

    expect(ioEmit).not.toHaveBeenCalled();
  });

  it('reconcile writes no credential and recycles no engine — it fixes the pointer only', async () => {
    // A repair implemented as "switch to the owner" would overwrite the owner's newer live token
    // with that slot's older stored copy: a repair button that destroys a token.
    const res = buildRes();

    await reconcileAccounts({} as unknown as Request, res);

    expect(accountStorageService.switchAccount).not.toHaveBeenCalled();
    expect(recycleResidentEnginesMock).not.toHaveBeenCalled();
    expect(rateLimitProbeService.invalidateTokenCache).not.toHaveBeenCalled();
  });
});
