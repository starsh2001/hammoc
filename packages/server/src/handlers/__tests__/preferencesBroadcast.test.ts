/**
 * Story 56.2: broadcastPreferencesChange — theme-bundle sync filter.
 *
 * The theme bundle (theme + themePresetLight + themePresetDark) is stripped as
 * one unit unless `themeSyncEnabled === true`; themeSyncEnabled itself always
 * goes out; credential fields and diffLayout are always stripped; the origin
 * socket never receives its own change.
 *
 * Strategy: real socket.io server via `initializeWebSocket()`, two client
 * sockets, call `broadcastPreferencesChange(prefs, originSocketId)` directly.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'http';
import type { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket as ClientSocket } from 'socket.io-client';
import type { UserPreferences } from '@hammoc/shared';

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

// Mock dashboardService (websocket.ts import).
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

import { initializeWebSocket, broadcastPreferencesChange } from '../websocket.js';

const TEST_PORT = 3016;

const BASE: UserPreferences = {
  theme: 'light',
  themePresetLight: 'warm-paper',
  themePresetDark: 'navy',
  diffLayout: 'inline',
  telegram: { botToken: 'secret', chatId: '1' },
  webPush: { enabled: true },
  language: 'ko',
} as UserPreferences;

const connectClient = (): Promise<ClientSocket> =>
  new Promise((resolve, reject) => {
    const sock = ioc(`http://localhost:${TEST_PORT}`, { transports: ['websocket'], forceNew: true });
    sock.once('connect', () => resolve(sock));
    sock.once('connect_error', (err) => reject(err));
  });

describe('broadcastPreferencesChange — theme bundle sync filter', () => {
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
  let originSocket: ClientSocket;
  let otherSocket: ClientSocket;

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

  afterEach(() => {
    if (originSocket?.connected) originSocket.disconnect();
    if (otherSocket?.connected) otherSocket.disconnect();
  });

  /** Broadcast `prefs` from the origin socket; return what origin and the other socket received. */
  async function broadcast(prefs: UserPreferences) {
    originSocket = await connectClient();
    otherSocket = await connectClient();
    let originReceived: UserPreferences | null = null;
    let otherReceived: UserPreferences | null = null;
    originSocket.on('preferences:changed', (p: { preferences: UserPreferences }) => { originReceived = p.preferences; });
    otherSocket.on('preferences:changed', (p: { preferences: UserPreferences }) => { otherReceived = p.preferences; });
    broadcastPreferencesChange(prefs, originSocket.id);
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    return { originReceived, otherReceived: otherReceived as UserPreferences | null };
  }

  it('strips the whole theme bundle when the toggle is absent', async () => {
    const { otherReceived } = await broadcast({ ...BASE });
    expect(otherReceived).not.toBeNull();
    expect(otherReceived).not.toHaveProperty('theme');
    expect(otherReceived).not.toHaveProperty('themePresetLight');
    expect(otherReceived).not.toHaveProperty('themePresetDark');
    expect(otherReceived!.language).toBe('ko');
  });

  it('strips the whole theme bundle when the toggle is false, but sends the toggle', async () => {
    const { otherReceived } = await broadcast({ ...BASE, themeSyncEnabled: false });
    expect(otherReceived).not.toHaveProperty('theme');
    expect(otherReceived).not.toHaveProperty('themePresetLight');
    expect(otherReceived).not.toHaveProperty('themePresetDark');
    expect(otherReceived!.themeSyncEnabled).toBe(false);
  });

  it('includes the whole theme bundle and the toggle when the toggle is true', async () => {
    const { otherReceived } = await broadcast({ ...BASE, themeSyncEnabled: true });
    expect(otherReceived!.theme).toBe('light');
    expect(otherReceived!.themePresetLight).toBe('warm-paper');
    expect(otherReceived!.themePresetDark).toBe('navy');
    expect(otherReceived!.themeSyncEnabled).toBe(true);
  });

  it.each([undefined, false, true])('always strips diffLayout · telegram · webPush (toggle=%s)', async (toggle) => {
    const { otherReceived } = await broadcast({ ...BASE, themeSyncEnabled: toggle });
    expect(otherReceived).not.toHaveProperty('diffLayout');
    expect(otherReceived).not.toHaveProperty('telegram');
    expect(otherReceived).not.toHaveProperty('webPush');
  });

  it('never sends the change back to the origin socket', async () => {
    const { originReceived, otherReceived } = await broadcast({ ...BASE, themeSyncEnabled: true });
    expect(originReceived).toBeNull();
    expect(otherReceived).not.toBeNull();
  });
});
