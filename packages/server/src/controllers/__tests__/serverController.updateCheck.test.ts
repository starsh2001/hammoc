/**
 * Story 61.9: the update check as a shared function (checkForUpdate) — the registry answer,
 * a failure, a development checkout — and the route keeping its 200 / 501 / 502 / 403 answers.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request, Response } from 'express';

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('fs');
  vi.doUnmock('child_process');
  vi.resetModules();
});

/** Load the controller with isDevMode decided by fs.existsSync, and npm answering `answer`. */
async function load(opts: { dev: boolean; answer: { err?: Error; stdout?: string } }) {
  vi.resetModules();
  vi.doMock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    const existsSync = (p: unknown) => (opts.dev ? true : String(p).endsWith('npm.cmd') && actual.existsSync(String(p)));
    return { ...actual, existsSync, default: { ...actual, existsSync } };
  });
  const execFile = vi.fn((_cmd: string, _args: string[], _o: unknown, cb: (err: Error | null, stdout: string) => void) => {
    cb(opts.answer.err ?? null, opts.answer.stdout ?? '');
  });
  vi.doMock('child_process', () => {
    const mod = { execSync: () => 'npm', execFile, spawn: vi.fn() };
    return { ...mod, default: mod };
  });
  const mod = await import('../serverController.js');
  return { ...mod, execFile };
}

function reqRes(remoteAddress = '127.0.0.1') {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  const res = { status, json } as unknown as Response;
  const req = { socket: { remoteAddress }, headers: {}, body: {}, t: (key: string) => key } as unknown as Request;
  return { req, res, status, json };
}

describe('checkForUpdate (Story 61.9)', () => {
  it('compares the registry version with this one', async () => {
    const { checkForUpdate, readServerInfo } = await load({ dev: false, answer: { stdout: '99.0.0\n' } });
    const r = await checkForUpdate();
    expect(r).toEqual({ ok: true, currentVersion: readServerInfo().version, latestVersion: '99.0.0', updateAvailable: true });
  });

  it('reports a registry failure and a development checkout without asking npm', async () => {
    const down = await load({ dev: false, answer: { err: new Error('ENOTFOUND') } });
    expect(await down.checkForUpdate()).toEqual({ ok: false, reason: 'registry-error' });
    const dev = await load({ dev: true, answer: {} });
    expect(await dev.checkForUpdate()).toEqual({ ok: false, reason: 'not-applicable' });
    expect(dev.execFile).not.toHaveBeenCalled();
  });

  it('keeps the route answers: 200 with the versions, 502 on a failure, 501 in development, 403 off the local network', async () => {
    const ok = await load({ dev: false, answer: { stdout: '1.0.0' } });
    let rr = reqRes();
    await ok.serverController.checkUpdate(rr.req, rr.res);
    expect(rr.json).toHaveBeenCalledWith(expect.objectContaining({ latestVersion: '1.0.0' }));
    expect(rr.status).not.toHaveBeenCalled();

    const down = await load({ dev: false, answer: { err: new Error('x') } });
    rr = reqRes();
    await down.serverController.checkUpdate(rr.req, rr.res);
    expect(rr.status).toHaveBeenCalledWith(502);

    const dev = await load({ dev: true, answer: {} });
    rr = reqRes();
    await dev.serverController.checkUpdate(rr.req, rr.res);
    expect(rr.status).toHaveBeenCalledWith(501);

    rr = reqRes('8.8.8.8');
    await ok.serverController.checkUpdate(rr.req, rr.res);
    expect(rr.status).toHaveBeenCalledWith(403);
  });
});
