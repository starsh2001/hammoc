/**
 * RU-02 v2 verify10 #10: the in-app restart / update exit closes the resident engines first.
 *
 * It ended the process without the signals, so the shutdown that closes every resident engine
 * (and keeps each conversation's times across the engine's exit housekeeping) never ran — the
 * engines wrote that housekeeping after the server was gone and every conversation that had a
 * resident engine jumped to the restart time in the session list.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';

const ORIG_TOKEN = process.env.HAMMOC_LAUNCHER_TOKEN;

afterEach(() => {
  if (ORIG_TOKEN === undefined) delete process.env.HAMMOC_LAUNCHER_TOKEN;
  else process.env.HAMMOC_LAUNCHER_TOKEN = ORIG_TOKEN;
  vi.restoreAllMocks();
  vi.doUnmock('fs');
  vi.doUnmock('child_process');
  vi.doUnmock('../../handlers/websocket.js');
  vi.doUnmock('../../services/updateStaging.js');
  vi.resetModules();
});

/** A non-dev controller; `close` stands in for the resident engines' shutdown. */
async function load(close: () => Promise<void>, stageUpdate: () => Promise<void> = async () => {}) {
  vi.resetModules();
  // The update installs into a staging folder first (Story BS-53) — stood in for here.
  vi.doMock('../../services/updateStaging.js', () => ({ stageUpdate: vi.fn(stageUpdate), createNpmRunner: vi.fn() }));
  vi.doMock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    const existsSync = () => false;
    const writeFileSync = () => {};
    return { ...actual, existsSync, writeFileSync, default: { ...actual, existsSync, writeFileSync } };
  });
  vi.doMock('child_process', () => {
    // The successor is spawned: it reports 'spawn' on the next tick, as node does.
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      setImmediate(() => child.emit('spawn'));
      return child;
    });
    const mod = { execSync: () => { throw new Error('not found'); }, execFile: vi.fn(), spawn };
    return { ...mod, default: mod };
  });
  const shutdownEngineResidency = vi.fn(close);
  vi.doMock('../../handlers/websocket.js', () => ({ shutdownEngineResidency }));
  const { serverController, readBuildStatus } = await import('../serverController.js');
  return { serverController, shutdownEngineResidency, readBuildStatus };
}

function reqRes() {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {}, body: { version: '9.9.9' }, t: (k: string) => k } as unknown as Request;
  return { req, res: { status, json } as unknown as Response };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('in-app restart / update exit (RU-02 v2 verify10 #10)', () => {
  it('a launcher-managed restart closes the resident engines and exits only once they are closed', async () => {
    process.env.HAMMOC_LAUNCHER_TOKEN = 'test-token';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const closing = deferred();
    const { serverController, shutdownEngineResidency } = await load(() => closing.promise);
    const { req, res } = reqRes();

    await serverController.restart(req, res);

    await vi.waitFor(() => expect(shutdownEngineResidency).toHaveBeenCalledTimes(1));
    await sleep(700); // past the old fixed 500 ms exit
    expect(exitSpy).not.toHaveBeenCalled();
    closing.resolve();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(86));
  });

  it('a self-respawning update closes the resident engines before the old server exits', async () => {
    delete process.env.HAMMOC_LAUNCHER_TOKEN;
    const order: string[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { order.push(`exit ${code}`); }) as never);
    const { serverController, shutdownEngineResidency } = await load(async () => { order.push('engines closed'); });
    const { req, res } = reqRes();

    await serverController.update(req, res);

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(shutdownEngineResidency).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['engines closed', 'exit 0']);
  });

  it('a close that never ends still lets the server exit at the 2 s cap', async () => {
    process.env.HAMMOC_LAUNCHER_TOKEN = 'test-token';
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { serverController } = await load(() => new Promise<void>(() => {}));
    const { req, res } = reqRes();

    const started = Date.now();
    await serverController.update(req, res);

    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(87), { timeout: 4000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('an update whose version does not install stops before anything exits (Story BS-53)', async () => {
    delete process.env.HAMMOC_LAUNCHER_TOKEN;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { serverController, shutdownEngineResidency, readBuildStatus } = await load(async () => {}, async () => { throw new Error('gyp ERR! build error'); });
    const { req, res } = reqRes();

    await serverController.update(req, res);

    await vi.waitFor(() => expect(readBuildStatus().status).toBe('failed'));
    expect(readBuildStatus().error).toContain('gyp ERR! build error');
    await sleep(700);
    expect(shutdownEngineResidency).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
