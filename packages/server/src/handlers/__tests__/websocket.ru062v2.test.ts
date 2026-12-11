/**
 * RU-06.2 v2 verdict findings (Story 65.4) — the server side of the in-app Claude login and
 * logout, numbered as in docs/code-review/RU-06.2.verdict.v2.md:
 *  #2  a completed login is announced to every tab as an account switch;
 *  #15 a logout answers its own request with the outcome;
 *  #16 leaving the login screen ends the connection's login PTY.
 * Plus RU-06.1 v2 #20 (docs/code-review/RU-06.1.verdict.v2.md): how a deferred login capture
 * ends reaches every tab, and "try again" reaches the service. And RU-06.1 v2 verify17 new-A
 * (verdict #29): the CLI's first-run mark is in place before the login PTY spawns.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, Socket as ClientSocket } from 'socket.io-client';
import { deleteCredentials } from '../../services/claudeLoginService.js';
import { accountStorageService } from '../../services/accountStorageService.js';
import { EngineResidencyRegistry } from '../../services/engineResidencyRegistry.js';

const { loginState } = vi.hoisted(() => ({
  loginState: {
    sessions: [] as Array<{
      started: boolean;
      disposed: boolean;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cb: any;
    }>,
  },
}));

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
    getProjectStatus: vi.fn().mockResolvedValue({ projectSlug: 'test', activeSessionCount: 0, totalSessionCount: 0, terminalCount: 0 }),
  },
}));

vi.mock('../../services/claudeLoginService.js', () => ({
  ClaudeLoginSession: class MockClaudeLoginSession {
    private record;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(cb: any) {
      this.record = { started: false, disposed: false, cb };
      loginState.sessions.push(this.record);
    }
    start() { this.record.started = true; }
    dispose() { this.record.disposed = true; }
    selectMethod() {}
    submitCode() {}
  },
  deleteCredentials: vi.fn(() => true),
}));

vi.mock('../../services/accountStorageService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/accountStorageService.js')>();
  return {
    ...actual,
    accountStorageService: {
      ...actual.accountStorageService,
      resnapshotAndSave: vi.fn().mockResolvedValue(undefined),
      ensureCliOnboardingComplete: vi.fn().mockResolvedValue(true),
      captureActiveCredential: vi.fn().mockResolvedValue(null),
      onDeferredCaptureSettled: vi.fn(() => () => {}),
      retryLoginCapture: vi.fn().mockResolvedValue(undefined),
      clearCliIdentity: vi.fn().mockResolvedValue(undefined),
      setActiveKey: vi.fn().mockResolvedValue(undefined),
      // Spreading the instance keeps only its own fields, not the class's methods — so the
      // credential record a login / logout's recycle reads must be listed here (SR-A v2 #5·#11).
      getLastDriftConclusion: vi.fn(() => null),
      getActiveKey: vi.fn().mockResolvedValue(null),
      getLiveCredentialSignature: vi.fn().mockResolvedValue({ identity: null, fingerprint: null }),
    },
  };
});

vi.mock('../../services/accountInfoService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/accountInfoService.js')>();
  actual.accountInfoService.clear = vi.fn();
  return actual;
});

vi.mock('../../services/rateLimitProbeService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/rateLimitProbeService.js')>();
  actual.rateLimitProbeService.invalidateTokenCache = vi.fn();
  return actual;
});

import { initializeWebSocket } from '../websocket.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await sleep(20);
  }
  return true;
}

describe('RU-06.2 v2 — in-app Claude login / logout over the socket', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let port = 0;
  const clients: ClientSocket[] = [];

  async function connect(): Promise<ClientSocket> {
    const socket = await new Promise<ClientSocket>((resolve) => {
      const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
      s.on('connect', () => resolve(s));
    });
    clients.push(socket);
    return socket;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    loginState.sessions = [];
    httpServer = createServer();
    ioServer = await initializeWebSocket(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) if (c.connected) c.disconnect();
    await new Promise<void>((resolve) => ioServer.close(() => httpServer.close(() => resolve())));
  });

  it('#2 a completed login reaches every tab as an account switch (the plan and usage follow it)', async () => {
    vi.mocked(accountStorageService.captureActiveCredential).mockResolvedValueOnce({
      key: 'b@example.com',
      account: { email: 'b@example.com', tier: 'pro' } as never,
    });
    const loginTab = await connect();
    const otherTab = await connect();
    const heard: unknown[] = [];
    otherTab.on('account:switched', (e: unknown) => heard.push(e));

    loginTab.emit('auth:start');
    expect(await waitFor(() => loginState.sessions.length === 1)).toBe(true);
    await loginState.sessions[0].cb.onLoginFinished({ email: 'b@example.com', subscriptionType: 'pro' });

    expect(await waitFor(() => heard.length === 1)).toBe(true);
    expect(heard[0]).toEqual({ key: 'b@example.com', email: 'b@example.com', tier: 'pro' });
  });

  describe('RU-06.1 v2 #20 deferred login capture', () => {
    const settledListener = () => {
      const calls = vi.mocked(accountStorageService.onDeferredCaptureSettled).mock.calls;
      return calls[calls.length - 1][0];
    };

    it('a deferred save reaches every tab as a switch plus a saved notice', async () => {
      const tab = await connect();
      const heard: Array<[string, unknown]> = [];
      tab.on('account:switched', (e: unknown) => heard.push(['switched', e]));
      tab.on('account:capture-settled', (e: unknown) => heard.push(['settled', e]));

      settledListener()({
        saved: true,
        key: 'b@example.com',
        account: { email: 'b@example.com', tier: 'pro' } as never,
        active: true,
      });

      expect(await waitFor(() => heard.length === 2)).toBe(true);
      expect(heard).toEqual([
        ['switched', { key: 'b@example.com', email: 'b@example.com', tier: 'pro' }],
        ['settled', { saved: true }],
      ]);
    });

    // verify5 new-2: stored by another path after it stopped being the live login — announcing a
    // switch to it would tell every tab the wrong account is active.
    it('a save of a login that is no longer live is announced without a switch', async () => {
      const tab = await connect();
      const heard: Array<[string, unknown]> = [];
      tab.on('account:switched', (e: unknown) => heard.push(['switched', e]));
      tab.on('account:capture-settled', (e: unknown) => heard.push(['settled', e]));

      settledListener()({
        saved: true,
        key: 'b@example.com',
        account: { email: 'b@example.com', tier: 'pro' } as never,
        active: false,
      });

      expect(await waitFor(() => heard.length === 1)).toBe(true);
      expect(heard).toEqual([['settled', { saved: true }]]);
    });

    it('a give-up is announced without a switch, with its reason', async () => {
      const tab = await connect();
      const heard: Array<[string, unknown]> = [];
      tab.on('account:switched', (e: unknown) => heard.push(['switched', e]));
      tab.on('account:capture-settled', (e: unknown) => heard.push(['settled', e]));

      settledListener()({ saved: false, reason: 'unverified' });
      settledListener()({ saved: false, reason: 'gone' });

      expect(await waitFor(() => heard.length === 2)).toBe(true);
      expect(heard).toEqual([
        ['settled', { saved: false, reason: 'unverified' }],
        ['settled', { saved: false, reason: 'gone' }],
      ]);
    });

    it('"try again" from a tab asks the service to capture afresh', async () => {
      const tab = await connect();
      tab.emit('account:capture-retry');
      expect(await waitFor(() => vi.mocked(accountStorageService.retryLoginCapture).mock.calls.length === 1)).toBe(true);
    });
  });

  describe('RU-06.1 v2 verify17 new-A — the CLI first-run mark before the login PTY', () => {
    it('spawns the login session only after the mark is written', async () => {
      let release: (() => void) | undefined;
      vi.mocked(accountStorageService.ensureCliOnboardingComplete).mockImplementationOnce(
        () => new Promise((resolve) => { release = () => resolve(true); }),
      );
      const client = await connect();
      client.emit('auth:start');
      expect(await waitFor(() => release !== undefined)).toBe(true);
      await sleep(100);
      expect(loginState.sessions).toHaveLength(0);

      release!();

      expect(await waitFor(() => loginState.sessions.length === 1 && loginState.sessions[0].started)).toBe(true);
    });

    it('still starts the login when the mark cannot be written (the stage deadline names the screen)', async () => {
      vi.mocked(accountStorageService.ensureCliOnboardingComplete).mockRejectedValueOnce(new Error('EACCES'));
      const client = await connect();
      client.emit('auth:start');

      expect(await waitFor(() => loginState.sessions.length === 1 && loginState.sessions[0].started)).toBe(true);
    });
  });

  describe('#20 auth:error carries the failure kind', () => {
    it('forwards the session\'s reason next to its diagnostic', async () => {
      const client = await connect();
      const errors: unknown[] = [];
      client.on('auth:error', (e: unknown) => errors.push(e));
      client.emit('auth:start');
      expect(await waitFor(() => loginState.sessions.length === 1 && loginState.sessions[0].started)).toBe(true);

      loginState.sessions[0].cb.onError('claude CLI exited (code 0) before login completed', 'exited-early');

      expect(await waitFor(() => errors.length === 1)).toBe(true);
      expect(errors[0]).toEqual({
        message: 'claude CLI exited (code 0) before login completed',
        reason: 'exited-early',
      });
    });
  });

  describe('#16 auth:cancel', () => {
    it('ends the connection\'s running login session', async () => {
      const client = await connect();
      client.emit('auth:start');
      expect(await waitFor(() => loginState.sessions.length === 1 && loginState.sessions[0].started)).toBe(true);

      client.emit('auth:cancel');

      expect(await waitFor(() => loginState.sessions[0].disposed)).toBe(true);
    });

    it('a start still in its awaits spawns nothing once cancelled', async () => {
      let release: (() => void) | undefined;
      vi.mocked(accountStorageService.resnapshotAndSave).mockImplementationOnce(
        () => new Promise((resolve) => { release = () => resolve(undefined); }),
      );
      const client = await connect();
      client.emit('auth:start');
      expect(await waitFor(() => release !== undefined)).toBe(true);
      client.emit('auth:cancel');
      await sleep(100);
      release!();
      await sleep(100);

      expect(loginState.sessions).toHaveLength(0);
    });
  });

  // SR-A v2 #5 (docs/code-review/SR-A.verdict.v2.md): a login or logout is a credential change
  // for the resident engines too — they hold the previous account's token in memory.
  describe('SR-A v2 #5 resident engines follow an in-app login / logout', () => {
    it('a completed login marks and recycles the resident engines', async () => {
      const mark = vi.spyOn(EngineResidencyRegistry.prototype, 'markCredentialChanged');
      const recycle = vi.spyOn(EngineResidencyRegistry.prototype, 'recycleIdle');
      const tab = await connect();
      tab.emit('auth:start');
      expect(await waitFor(() => loginState.sessions.length === 1)).toBe(true);
      await loginState.sessions[0].cb.onLoginFinished({ email: 'b@example.com', subscriptionType: 'pro' });

      expect(mark).toHaveBeenCalled();
      expect(recycle).toHaveBeenCalledWith('credential-change');
      // SR-A v2 verify3 new-A: the recycle records the credential it applied, so the drift tick
      // does not apply the same change again.
      expect(accountStorageService.getLiveCredentialSignature).toHaveBeenCalled();
      mark.mockRestore();
      recycle.mockRestore();
    });

    it('a completed logout marks and recycles the resident engines', async () => {
      const mark = vi.spyOn(EngineResidencyRegistry.prototype, 'markCredentialChanged');
      const recycle = vi.spyOn(EngineResidencyRegistry.prototype, 'recycleIdle');
      const client = await connect();

      const result = await new Promise<{ ok: boolean }>((resolve) => client.emit('auth:logout', resolve));

      expect(result).toEqual({ ok: true });
      expect(mark).toHaveBeenCalled();
      expect(recycle).toHaveBeenCalledWith('credential-change');
      // SR-A v2 verify3 new-A: the recycle records the credential it applied, so the drift tick
      // does not apply the same change again.
      expect(accountStorageService.getLiveCredentialSignature).toHaveBeenCalled();
      mark.mockRestore();
      recycle.mockRestore();
    });
  });

  describe('#15 auth:logout answers its own request', () => {
    it('reports a failed credential deletion to the request, not on the login error channel', async () => {
      vi.mocked(deleteCredentials).mockReturnValueOnce(false);
      const client = await connect();
      const errors: unknown[] = [];
      client.on('auth:error', (e: unknown) => errors.push(e));

      const result = await new Promise<{ ok: boolean }>((resolve) => client.emit('auth:logout', resolve));

      expect(result).toEqual({ ok: false });
      await sleep(50);
      expect(errors).toHaveLength(0);
    });

    it('confirms a completed logout', async () => {
      const client = await connect();
      let loggedOut = false;
      client.on('account:logged-out', () => { loggedOut = true; });

      const result = await new Promise<{ ok: boolean }>((resolve) => client.emit('auth:logout', resolve));

      expect(result).toEqual({ ok: true });
      expect(loggedOut).toBe(true);
    });

    it('still uses the error channel for a client that sends no callback', async () => {
      vi.mocked(deleteCredentials).mockReturnValueOnce(false);
      const client = await connect();
      const errors: unknown[] = [];
      client.on('auth:error', (e: unknown) => errors.push(e));

      client.emit('auth:logout');

      expect(await waitFor(() => errors.length === 1)).toBe(true);
    });
  });
});
