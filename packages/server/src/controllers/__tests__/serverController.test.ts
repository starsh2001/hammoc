/**
 * serverController Tests — Story BS-6
 *
 * Verifies that GET /api/server/info reports `isDebugMode`, mirroring the HAMMOC_DEBUG gate.
 * `config.debug.enabled` is evaluated from process.env at config-module load, so each case
 * sets the env var, resets the module registry, and dynamically imports a fresh controller.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'os';
import type { Request, Response } from 'express';

describe('serverController.info — isDebugMode (Story BS-6)', () => {
  const ORIG = process.env.HAMMOC_DEBUG;

  afterEach(() => {
    if (ORIG === undefined) delete process.env.HAMMOC_DEBUG;
    else process.env.HAMMOC_DEBUG = ORIG;
    vi.resetModules();
  });

  async function callInfo(): Promise<Record<string, unknown>> {
    vi.resetModules();
    const { serverController } = await import('../serverController.js');
    let body: Record<string, unknown> = {};
    const res = { json: (b: Record<string, unknown>) => { body = b; } } as unknown as Response;
    await serverController.info({} as Request, res);
    return body;
  }

  it('returns isDebugMode:true when HAMMOC_DEBUG=1', async () => {
    process.env.HAMMOC_DEBUG = '1';
    const body = await callInfo();
    expect(body.isDebugMode).toBe(true);
  });

  it('returns isDebugMode:false when HAMMOC_DEBUG is not set', async () => {
    delete process.env.HAMMOC_DEBUG;
    const body = await callInfo();
    expect(body.isDebugMode).toBe(false);
  });
});

describe('serverController.info — debugDefaults (RU-13.1 v2 #43)', () => {
  const KEYS = ['HAMMOC_DEBUG', 'ENABLE_TEST_ENDPOINTS', 'LOG_LEVEL', 'HAMMOC_CLI_DEBUG', 'HAMMOC_CLI_PTY_DUMP', 'HAMMOC_CLI_TOOL_TRACE'] as const;
  const ORIG = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

  afterEach(() => {
    for (const k of KEYS) {
      if (ORIG[k] === undefined) delete process.env[k];
      else process.env[k] = ORIG[k];
    }
    vi.resetModules();
  });

  async function info(): Promise<Record<string, unknown>> {
    vi.resetModules();
    const { readServerInfo } = await import('../serverController.js');
    return readServerInfo() as unknown as Record<string, unknown>;
  }

  it('in debug mode carries the env-derived defaults the panel shows when a preference is unset', async () => {
    process.env.HAMMOC_DEBUG = '1';
    process.env.ENABLE_TEST_ENDPOINTS = 'true';
    process.env.LOG_LEVEL = 'debug';
    process.env.HAMMOC_CLI_PTY_DUMP = '1';
    delete process.env.HAMMOC_CLI_DEBUG;
    delete process.env.HAMMOC_CLI_TOOL_TRACE;
    expect((await info()).debugDefaults).toEqual({
      cliTrace: false, ptyDump: true, toolTrace: false, testEndpoints: true, serverLogLevel: 'DEBUG',
    });
  });

  it('outside debug mode carries none', async () => {
    delete process.env.HAMMOC_DEBUG;
    process.env.ENABLE_TEST_ENDPOINTS = 'true';
    expect(await info()).not.toHaveProperty('debugDefaults');
  });
});

describe('serverController.info — localIP follows the bind address (RU-13.1 v2 #42)', () => {
  const ORIG = process.env.HOST;

  afterEach(() => {
    if (ORIG === undefined) delete process.env.HOST;
    else process.env.HOST = ORIG;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function localIPFor(host: string): Promise<unknown> {
    process.env.HOST = host;
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      Ethernet: [{ address: '192.168.1.11', family: 'IPv4', internal: false } as os.NetworkInterfaceInfo],
      vEthernet: [{ address: '172.19.176.1', family: 'IPv4', internal: false } as os.NetworkInterfaceInfo],
    });
    vi.resetModules();
    const { readServerInfo } = await import('../serverController.js');
    return readServerInfo().localIP;
  }

  it.each([
    ['0.0.0.0', '192.168.1.11'],
    ['::', '192.168.1.11'],
    ['127.0.0.1', null],
    ['::1', null],
    ['localhost', null],
    ['127.0.0.2', '127.0.0.2'],
    ['172.19.176.1', '172.19.176.1'],
  ])('bind %s → %s', async (host, expected) => {
    expect(await localIPFor(host)).toBe(expected);
  });
});

describe('serverController — launcher-managed mode', () => {
  const ORIG_TOKEN = process.env.HAMMOC_LAUNCHER_TOKEN;

  afterEach(() => {
    if (ORIG_TOKEN === undefined) delete process.env.HAMMOC_LAUNCHER_TOKEN;
    else process.env.HAMMOC_LAUNCHER_TOKEN = ORIG_TOKEN;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock('fs');
    vi.doUnmock('child_process');
    vi.doUnmock('../../handlers/websocket.js');
    vi.doUnmock('../../services/updateStaging.js');
    vi.resetModules();
  });

  /** Load the controller with fs.existsSync → false so isDevMode is false (npm-install shape). */
  async function loadNonDevController() {
    vi.resetModules();
    vi.doMock('fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('fs')>();
      const existsSync = () => false;
      return { ...actual, existsSync, default: { ...actual, existsSync } };
    });
    vi.doMock('child_process', () => {
      const mod = { execSync: () => 'npm', execFile: vi.fn(), spawn: vi.fn() };
      return { ...mod, default: mod };
    });
    // The exit closes the resident engines first (RU-02 v2 verify10 #10).
    vi.doMock('../../handlers/websocket.js', () => ({ shutdownEngineResidency: vi.fn(async () => {}) }));
    // The update installs into a staging folder first (Story BS-53) — stood in for here.
    vi.doMock('../../services/updateStaging.js', () => ({ stageUpdate: vi.fn(async () => {}), createNpmRunner: vi.fn() }));
    const { serverController } = await import('../serverController.js');
    return serverController;
  }

  function makeReqRes(remoteAddress = '127.0.0.1') {
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();
    const res = { status, json } as unknown as Response;
    const req = {
      socket: { remoteAddress },
      headers: {},
      body: { version: '9.9.9' },
      t: (key: string) => key,
    } as unknown as Request;
    return { req, res, status, json };
  }

  it('restart in non-dev managed mode responds OK and exits with LAUNCHER_EXIT_RESTART (86)', async () => {
    process.env.HAMMOC_LAUNCHER_TOKEN = 'test-token';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const controller = await loadNonDevController();
    const { req, res, status, json } = makeReqRes();

    await controller.restart(req, res);

    expect(status).not.toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalled();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(86));
  });

  it('update in non-dev managed mode responds OK and exits with LAUNCHER_EXIT_UPDATE (87)', async () => {
    process.env.HAMMOC_LAUNCHER_TOKEN = 'test-token';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const controller = await loadNonDevController();
    const { req, res, status, json } = makeReqRes();

    await controller.update(req, res);

    expect(status).not.toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalled();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(87));
  });

  it('restart in non-dev WITHOUT managed mode stays dev-only (403 DEV_ONLY)', async () => {
    delete process.env.HAMMOC_LAUNCHER_TOKEN;
    const controller = await loadNonDevController();
    const { req, res, status, json } = makeReqRes();

    await controller.restart(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'DEV_ONLY' }) })
    );
  });

  it('managed mode does not relax the local-IP gate (403 FORBIDDEN for public IP)', async () => {
    process.env.HAMMOC_LAUNCHER_TOKEN = 'test-token';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const controller = await loadNonDevController();
    const { req, res, status, json } = makeReqRes('8.8.8.8');

    await controller.restart(req, res);

    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'FORBIDDEN' }) })
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
