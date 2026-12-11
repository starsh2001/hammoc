/**
 * Story BS-18 AC13d: the account-drift broadcast decision.
 *
 * This is the one defect in the story that a storage-service test CANNOT see. The stored
 * conclusion is updated correctly by every plausible implementation; what differs is *who
 * announced which transition*, and that only exists outside the storage layer.
 *
 * Five paths update the stored conclusion — a list read, this tick, the repair endpoint,
 * startup, and the list re-read a switch performs — while exactly one of them broadcasts. So
 * the tick cannot compare the stored value against its own previous state: by the time it
 * looks, one of the other four has already moved it and the transition reads as "nothing
 * changed". Two of those four are triggered on every tab by the switch broadcast, i.e. at the
 * precise moment drift is born. Hence a second value, "what did we last announce?", held here.
 *
 * Strategy follows snippetBroadcast.test.ts: a real socket.io server via `initializeWebSocket`,
 * one connected client, and the exported helper called DIRECTLY — the storage service is mocked
 * so each case can pose the exact combination of (stored conclusion, this tick's verdict) that
 * separates a correct implementation from a plausible wrong one.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'http';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import type { AccountDriftEvent } from '@hammoc/shared';

// Mock session middleware so any client can connect.
vi.mock('../../middleware/session.js', () => ({
  createSessionMiddleware: vi.fn().mockResolvedValue(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req: any, _res: any, next: any) => {
      req.session = { authenticated: true };
      next();
    },
  ),
}));

vi.mock('../../services/dashboardService.js', () => ({
  dashboardService: {
    invalidate: vi.fn(),
    getProjectStatus: vi.fn().mockResolvedValue({
      projectSlug: 'test',
      activeSessionCount: 0,
      totalSessionCount: 0,
      queueStatus: 'idle',
      terminalCount: 0,
    }),
  },
}));

// The connect handler starts usage polling; stubbing it keeps this suite off the network and
// captures the registered callbacks. Kept in a plain holder rather than read off the spy's call
// record: polling starts on the FIRST connection only, which is not this case's connection.
const { probeMock, polling } = vi.hoisted(() => {
  const polling: { broadcast?: (d: unknown) => void; tick?: () => void } = {};
  return {
    polling,
    probeMock: {
      startPolling: vi.fn((
        broadcast: (d: unknown) => void,
        _health?: unknown,
        _throttle?: unknown,
        tick?: () => void,
      ) => {
        polling.broadcast = broadcast;
        polling.tick = tick;
      }),
      stopPolling: vi.fn(),
      getCachedResult: vi.fn(() => null),
      getThrottledUntil: vi.fn(() => null),
      getApiHealth: vi.fn(() => null),
      invalidateTokenCache: vi.fn(),
      probeAndBroadcast: vi.fn(),
    },
  };
});
vi.mock('../../services/rateLimitProbeService.js', () => ({ rateLimitProbeService: probeMock }));

// The storage service is the detector; here it is a dial. `verifyStoreIntegrity` answers with
// THIS tick's verdict and `getLastDriftConclusion` with the currently stored one — deliberately
// independent, because the cases that matter are exactly where the two disagree.
type Signature = { identity: string | null; fingerprint: string | null };
/** The CLI's login identity + the live token's fingerprint (SR-A v2 #11). */
const SIGNED_IN_A: Signature = { identity: 'uuid-a/org-a', fingerprint: 'fp-a-000000' };
const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    verifyStoreIntegrity: vi.fn(async () => ({ state: 'clean' as const })),
    getLastDriftConclusion: vi.fn((): unknown => null),
    resnapshotAndSave: vi.fn(),
    captureActiveCredential: vi.fn(),
    onDeferredCaptureSettled: vi.fn(() => () => {}),
    clearCliIdentity: vi.fn(),
    setActiveKey: vi.fn(),
    getActiveKey: vi.fn(async (): Promise<string | null> => 'a@example.com'),
    getLiveCredentialSignature: vi.fn(async (): Promise<{ identity: string | null; fingerprint: string | null }> => ({ identity: null, fingerprint: null })),
  },
}));
vi.mock('../../services/accountStorageService.js', () => ({ accountStorageService: storageMock }));

import {
  initializeWebSocket,
  runAccountDriftTick,
  resetAccountDriftBroadcastState,
  recycleResidentEnginesForCredentialChange,
} from '../websocket.js';
import { EngineResidencyRegistry } from '../../services/engineResidencyRegistry.js';

const DRIFT_A: AccountDriftEvent = {
  actualKey: 'a@example.com',
  actualEmail: 'a@example.com',
  ledgerKey: 'b@example.com',
  ledgerEmail: 'b@example.com',
};
/** Same kind, different content — the transition a kind-only comparison swallows. */
const DRIFT_A_PRIME: AccountDriftEvent = { ...DRIFT_A, actualKey: 'c@example.com', actualEmail: 'c@example.com' };

describe('account drift broadcast — "currently true" vs "last announced"', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  const TEST_PORT = 3021;
  let client: ClientSocket;
  let received: Array<AccountDriftEvent | null>;

  beforeAll(async () => {
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(TEST_PORT, () => resolve());
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      ioServer.close(() => {
        httpServer.close(() => resolve());
      });
    });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // Module-global state: what one case announced would otherwise decide whether the next one
    // is allowed to announce anything.
    resetAccountDriftBroadcastState();
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'clean' as const });
    storageMock.getLastDriftConclusion.mockReturnValue(null);
    storageMock.getActiveKey.mockResolvedValue('a@example.com');
    storageMock.getLiveCredentialSignature.mockResolvedValue(SIGNED_IN_A);
    received = [];
    client = await new Promise<ClientSocket>((resolve, reject) => {
      const sock = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'], forceNew: true });
      sock.once('connect', () => resolve(sock));
      sock.once('connect_error', (err) => reject(err));
    });
    client.on('account:drift', (payload: AccountDriftEvent | null) => { received.push(payload); });
  });

  afterEach(() => {
    if (client?.connected) client.disconnect();
  });

  /** Let the local socket.io transport flush. */
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 80));

  it('announces a transition produced by a path that does not broadcast (the list read)', async () => {
    // THE case this suite exists for. A list read ran the check and stored "drift" without
    // announcing anything. An implementation that compares the stored value against its own
    // previous state sees drift-then-drift and stays silent — and every tab that was already
    // open never learns. Every other case here passes for that implementation too.
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });

    await runAccountDriftTick();
    await flush();

    expect(received).toEqual([DRIFT_A]);
  });

  it('announces the resolution the same way, so an open banner unmounts', async () => {
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });
    await runAccountDriftTick();
    await flush();

    // The repair endpoint ran in another tab and cleared the conclusion — silently, as designed.
    storageMock.getLastDriftConclusion.mockReturnValue(null);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'clean' as const });
    await runAccountDriftTick();
    await flush();

    // `null` is the all-clear: "no event" cannot mean "resolved" to a tab already showing it.
    expect(received).toEqual([DRIFT_A, null]);
  });

  it('does not re-announce an unchanged value every two minutes', async () => {
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });

    await runAccountDriftTick();
    await runAccountDriftTick();
    await flush();

    expect(received).toEqual([DRIFT_A]);
  });

  it('stays silent on a pending tick when the stored conclusion is already announced', async () => {
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });
    await runAccountDriftTick();
    await flush();
    received.length = 0;

    // A switch holds the ledger, so this tick computes nothing. Nothing changed, so nothing is
    // said — but note this is decided by the COMPARISON, not by the verdict being pending.
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'pending' as const });
    await runAccountDriftTick();
    await flush();

    expect(received).toEqual([]);
  });

  it('announces on a PENDING tick when the stored conclusion is still unannounced', async () => {
    // The only fixture separating "compare the stored value" from "compare this check's return
    // value" — everywhere else the tick's own check reaches the same conclusion, so both read
    // alike. Comparing the return value silences this tick, and once ownership stops being
    // locally resolvable (a surviving engine rotated the token) it stays pending until the next
    // startup, so the finding would never be announced at all.
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'pending' as const });

    await runAccountDriftTick();
    await flush();

    expect(received).toEqual([DRIFT_A]);
  });

  it('announces a drift→drift change of CONTENT, not just of kind', async () => {
    // What raises the banner is an unwritable ledger file — which says nothing about the
    // credential file, and other writers keep moving that. So the ledger side can be frozen
    // while the real owner changes. A kind-only comparison passes every case above and swallows
    // exactly this one, leaving other tabs naming the wrong account indefinitely.
    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });
    await runAccountDriftTick();
    await flush();

    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A_PRIME);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A_PRIME });
    await runAccountDriftTick();
    await flush();

    expect(received).toEqual([DRIFT_A, DRIFT_A_PRIME]);
  });

  // SR-A v2 #11: a terminal `claude /login` to another account — the integrity check re-points
  // the ledger at the new owner, and the resident engines (holding the old token) follow it.
  it('recycles the resident engines when the credential owner changed outside a switch', async () => {
    const mark = vi.spyOn(EngineResidencyRegistry.prototype, 'markCredentialChanged');
    try {
      await runAccountDriftTick(); // first look: records the owner only
      expect(mark).not.toHaveBeenCalled();

      storageMock.getActiveKey.mockResolvedValue('b@example.com');
      await runAccountDriftTick();
      expect(mark).toHaveBeenCalledTimes(1);

      await runAccountDriftTick(); // same owner — nothing more
      expect(mark).toHaveBeenCalledTimes(1);

      // An in-app switch applies its own change; the next tick must not apply it twice.
      storageMock.getActiveKey.mockResolvedValue('c@example.com');
      await recycleResidentEnginesForCredentialChange();
      expect(mark).toHaveBeenCalledTimes(2);
      await runAccountDriftTick();
      expect(mark).toHaveBeenCalledTimes(2);
    } finally {
      mark.mockRestore();
    }
  });

  // SR-A v2 #11 (verify round 1): the ledger CANNOT follow a terminal `claude /login` — its token
  // is new to every slot, so the active pointer stays on A. The CLI's identity cache and the live
  // token moving together are what say "someone logged in".
  it('recycles the resident engines after a terminal login the ledger cannot name', async () => {
    const mark = vi.spyOn(EngineResidencyRegistry.prototype, 'markCredentialChanged');
    try {
      await runAccountDriftTick(); // first look: records only

      // A token renewal: same identity, new token — not a login.
      storageMock.getLiveCredentialSignature.mockResolvedValue({ ...SIGNED_IN_A, fingerprint: 'fp-a-renewed' });
      await runAccountDriftTick();
      expect(mark).not.toHaveBeenCalled();

      // The identity moving under the same token (a CLI child flushing a previous identity, or
      // the cache re-derived after a switch dropped it) — not a login either.
      storageMock.getLiveCredentialSignature.mockResolvedValue({ identity: 'uuid-z/org-z', fingerprint: 'fp-a-000000' });
      await runAccountDriftTick();
      expect(mark).not.toHaveBeenCalled();
      storageMock.getLiveCredentialSignature.mockResolvedValue(SIGNED_IN_A);
      await runAccountDriftTick();
      expect(mark).not.toHaveBeenCalled();

      // `claude /login` as B: the CLI writes the credential first, then the identity. The ledger
      // pointer never moves.
      storageMock.getLiveCredentialSignature.mockResolvedValue({ ...SIGNED_IN_A, fingerprint: 'fp-b-000000' });
      await runAccountDriftTick();
      expect(mark).not.toHaveBeenCalled();
      storageMock.getLiveCredentialSignature.mockResolvedValue({ identity: 'uuid-b/org-b', fingerprint: 'fp-b-000000' });
      await runAccountDriftTick();
      expect(mark).toHaveBeenCalledTimes(1);

      await runAccountDriftTick(); // applied once
      expect(mark).toHaveBeenCalledTimes(1);
    } finally {
      mark.mockRestore();
    }
  });

  it('runs the check NON-BLOCKING, so a switch holding the ledger cannot stall the poll tick', async () => {
    await runAccountDriftTick();
    expect(storageMock.verifyStoreIntegrity).toHaveBeenCalledWith({ allowNetwork: false, wait: false });
  });

  it('is registered as the usage poller\'s tick hook, not as its success broadcast', async () => {
    // The wiring itself: hanging this on the broadcast callback would make a purely local check
    // inherit the usage API's failure modes and go unrun through a 30-minute backoff.
    expect(typeof polling.tick).toBe('function');
    expect(polling.tick).not.toBe(polling.broadcast);

    storageMock.getLastDriftConclusion.mockReturnValue(DRIFT_A);
    storageMock.verifyStoreIntegrity.mockResolvedValue({ state: 'drift' as const, drift: DRIFT_A });
    polling.tick!();
    await flush();

    expect(received).toEqual([DRIFT_A]);
  });

  // The repair endpoint's silence (AC13e) is asserted in accountController.test.ts, where the
  // real handler runs against a spied emitter — here the storage service is a mock, so the
  // question would answer itself.
});
