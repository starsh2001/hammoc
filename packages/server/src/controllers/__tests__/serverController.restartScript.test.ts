/**
 * RU-13.1 v2 #1 / #6: the restart / update script the server writes before it exits.
 *
 * #1 — a global install's update ran `npm install -g` with the package folder being replaced as
 * the working directory; Windows refused npm's rename of that busy folder (EBUSY), the install
 * rolled back and the server never came back.
 * #6 — the Windows batch's `set "K=V"` lines deleted every quote from a value and let a line
 * break end the line, running the rest of the value as a batch command.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The controller's own root: packages/server/src/controllers → four levels up.
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('fs');
  vi.doUnmock('child_process');
  vi.doUnmock('../../services/updateStaging.js');
  vi.resetModules();
});

/** A non-dev, non-launcher controller whose script write and spawn are captured. */
async function loadCapturing() {
  vi.resetModules();
  // The update installs into a staging folder first (Story BS-53) — stood in for here.
  vi.doMock('../../services/updateStaging.js', () => ({ stageUpdate: vi.fn(async () => {}), createNpmRunner: vi.fn() }));
  const written: string[] = [];
  const spawnOpts: Array<{ cwd?: string }> = [];
  vi.doMock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    const existsSync = () => false;
    const writeFileSync = (_p: unknown, data: unknown) => { written.push(String(data)); };
    return { ...actual, existsSync, writeFileSync, default: { ...actual, existsSync, writeFileSync } };
  });
  vi.doMock('child_process', () => {
    const spawn = vi.fn((_cmd: string, _args: string[], opts: { cwd?: string }) => {
      spawnOpts.push(opts);
      return Object.assign(new EventEmitter(), { unref: () => {} });
    });
    const mod = { execSync: () => { throw new Error('not found'); }, execFile: vi.fn(), spawn };
    return { ...mod, default: mod };
  });
  const mod = await import('../serverController.js');
  return { ...mod, written, spawnOpts };
}

function reqRes() {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {}, body: { version: '9.9.9' }, t: (k: string) => k } as unknown as Request;
  return { req, res: { status, json } as unknown as Response, status };
}

describe('update script working directory (#1)', () => {
  const savedToken = process.env.HAMMOC_LAUNCHER_TOKEN;
  afterEach(() => {
    if (savedToken === undefined) delete process.env.HAMMOC_LAUNCHER_TOKEN;
    else process.env.HAMMOC_LAUNCHER_TOKEN = savedToken;
  });

  it('never runs the update from inside the package it replaces', async () => {
    delete process.env.HAMMOC_LAUNCHER_TOKEN;
    // vitest's cwd (packages/server) lies inside the package root — the shape a server started
    // by an earlier update has.
    const c = await loadCapturing();
    const { req, res, status } = reqRes();
    await c.serverController.update(req, res);

    expect(status).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(c.written).toHaveLength(1));
    const script = c.written[0];
    const cdLine = script.split(/\r?\n/).find((l) => l.startsWith('cd '));
    const cdTarget = cdLine!.replace(/^cd (\/d )?"/, '').replace(/"$/, '');
    expect(path.resolve(cdTarget)).toBe(path.resolve(os.homedir()));
    expect(path.resolve(cdTarget)).not.toBe(path.resolve(PACKAGE_ROOT));
    expect(path.resolve(c.spawnOpts[0].cwd!)).toBe(path.resolve(os.homedir()));
  });

  it('keeps the running server\'s own working directory when it lies outside the package', async () => {
    delete process.env.HAMMOC_LAUNCHER_TOKEN;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-update-cwd-'));
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(outside);
    try {
      const c = await loadCapturing();
      const { req, res } = reqRes();
      await c.serverController.update(req, res);
      await vi.waitFor(() => expect(c.written).toHaveLength(1));
      const cdLine = c.written[0].split(/\r?\n/).find((l) => l.startsWith('cd '));
      expect(cdLine).toContain(process.platform === 'win32' ? outside : outside.replace(/\\/g, '/'));
    } finally {
      cwdSpy.mockRestore();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('windowsEnvSetLines (#6)', () => {
  const tricky: Record<string, string> = {
    RU131_QUOTED: '--require "C:/Program Files/x/hook.cjs"',
    RU131_SPECIALS: 'a&b|c<d>e^f(g)h"i',
    RU131_PERCENT: 'p%40ss %PATH% !x!',
    RU131_SPACES: '  lead and trail  ',
    RU131_EQUALS: 'k=v=w',
    RU131_INJECT: 'x"&echo INJECTED"',
  };

  it('keeps quotes and specials, and does not carry a value with a line break', async () => {
    const { windowsEnvSetLines } = await loadCapturing();
    const { lines, skipped } = windowsEnvSetLines({ ...tricky, RU131_LF: 'first\necho INJECTED-LINE', RU131_CR: 'a\rb', PATH: 'x' });

    expect(lines).toContain('set RU131_QUOTED=--require ^"C:/Program Files/x/hook.cjs^"');
    expect(skipped).toEqual(['RU131_LF', 'RU131_CR']);
    expect(lines.join('\n')).not.toContain('INJECTED-LINE');
    expect(lines.some((l) => l.startsWith('set PATH='))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('cmd.exe reads every value back verbatim', async () => {
    const { windowsEnvSetLines } = await loadCapturing();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-envset-'));
    try {
      const probe = path.join(dir, 'probe.cjs');
      fs.writeFileSync(probe, `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(tricky))}.map((k) => [k, process.env[k]]))));`);
      const bat = path.join(dir, 'probe.bat');
      fs.writeFileSync(bat, ['@echo off', 'setlocal DisableDelayedExpansion', ...windowsEnvSetLines(tricky).lines, `"${process.execPath}" "${probe}"`].join('\r\n'));
      const out = execFileSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', bat], { encoding: 'utf-8' });
      expect(JSON.parse(out)).toEqual(tricky);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
