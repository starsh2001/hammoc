/**
 * Story BS-53: the development "Rebuild & Restart" builds beside the running server first. A
 * failed build leaves the server up on the build it has; a successful one is put in place,
 * then the server exits into it — and a restart that cannot start puts the old build back.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('fs');
  vi.doUnmock('child_process');
  vi.doUnmock('../../handlers/websocket.js');
  vi.doUnmock('../../services/stagedBuild.js');
  vi.resetModules();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A development-checkout controller whose staged build is stood in for. */
async function loadDev(opts: { build?: () => Promise<void>; writeScript?: () => void } = {}) {
  vi.resetModules();
  delete process.env.HAMMOC_LAUNCHER_TOKEN;
  const order: string[] = [];
  vi.doMock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    // `.git` + packages/server/src → development mode.
    const existsSync = (p: unknown) => /(\.git|[\\/]src)$/.test(String(p)) || actual.existsSync(p as string);
    const writeFileSync = (...args: unknown[]) => {
      if (String(args[0]).includes('hammoc-restart')) {
        order.push('script');
        opts.writeScript?.();
        return;
      }
      (actual.writeFileSync as (...a: unknown[]) => void)(...args);
    };
    return { ...actual, existsSync, writeFileSync, default: { ...actual, existsSync, writeFileSync } };
  });
  vi.doMock('child_process', () => {
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      setImmediate(() => child.emit('spawn'));
      return child;
    });
    const mod = { execSync: () => { throw new Error('not found'); }, execFile: vi.fn(), spawn };
    return { ...mod, default: mod };
  });
  vi.doMock('../../handlers/websocket.js', () => ({ shutdownEngineResidency: vi.fn(async () => {}) }));
  const rollback = vi.fn(() => { order.push('rollback'); });
  vi.doMock('../../services/stagedBuild.js', () => ({
    buildStaged: vi.fn(async () => { order.push('build'); await opts.build?.(); }),
    installStagedBuild: vi.fn(() => { order.push('install'); return { rollback }; }),
    discardStagedBuild: vi.fn(),
  }));
  const mod = await import('../serverController.js');
  return { ...mod, order, rollback };
}

function reqRes() {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {}, body: {}, t: (k: string) => k } as unknown as Request;
  return { req, res: { status, json } as unknown as Response, status };
}

describe('development restart builds beside the running server (Story BS-53)', () => {
  it('builds, puts the build in place, then exits into it', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const c = await loadDev();
    const { req, res, status } = reqRes();

    await c.serverController.restart(req, res);

    expect(status).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(c.order).toEqual(['build', 'install', 'script']);
  });

  it('a failed build leaves the server up and reports failed', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const c = await loadDev({ build: async () => { throw new Error('client: tsc failed — TS2322'); } });
    const { req, res } = reqRes();

    await c.serverController.restart(req, res);

    await vi.waitFor(() => expect(c.readBuildStatus().status).toBe('failed'));
    expect(c.readBuildStatus().error).toContain('TS2322');
    expect(c.order).toEqual(['build']);
    await sleep(700);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('a restart script that cannot be written puts the old build back', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const c = await loadDev({ writeScript: () => { throw new Error('ENOSPC'); } });
    const { req, res } = reqRes();

    await c.serverController.restart(req, res);

    await vi.waitFor(() => expect(c.readBuildStatus().status).toBe('failed'));
    expect(c.order).toEqual(['build', 'install', 'script', 'rollback']);
    await sleep(700);
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
