/**
 * PtyService with a real shell (Unix only — ConPTY ends the process tree on its
 * own). RU-12.2 v2 #25: a closed terminal's shell must be gone, also when it
 * defers the hangup (bash after an Escape) or ignores it outright.
 */

import { describe, it, expect, afterEach } from 'vitest';
import os from 'os';
import { ptyService } from '../ptyService.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitUntil = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
};

describe.skipIf(process.platform === 'win32')('PtyService real shell close (RU-12.2 v2 #25)', () => {
  const originalShell = process.env.SHELL;
  afterEach(() => {
    process.env.SHELL = originalShell;
    ptyService.destroyAll();
  });

  it('ends bash that received an Escape before the close', async () => {
    process.env.SHELL = '/bin/bash';
    const { terminalId } = ptyService.createSession(os.tmpdir(), 'real-shell');
    const pid = ptyService.getSession(terminalId)!.pty.pid;
    await new Promise((r) => setTimeout(r, 300));
    ptyService.writeInput(terminalId, 'echo hi\x1b');
    await new Promise((r) => setTimeout(r, 200));

    ptyService.closeSession(terminalId);
    expect(await waitUntil(() => !alive(pid), 5000)).toBe(true);
  }, 10_000);

  it('kills a program that ignores the hangup', async () => {
    process.env.SHELL = '/bin/sh';
    const { terminalId } = ptyService.createSession(os.tmpdir(), 'real-shell');
    const pid = ptyService.getSession(terminalId)!.pty.pid;
    await new Promise((r) => setTimeout(r, 300));
    // The shell becomes a program that neither reads the terminal nor takes SIGHUP.
    ptyService.writeInput(terminalId, "trap '' HUP; exec sleep 600\n");
    await new Promise((r) => setTimeout(r, 300));

    ptyService.closeSession(terminalId);
    expect(alive(pid)).toBe(true);
    expect(await waitUntil(() => !alive(pid), 5000)).toBe(true);
  }, 10_000);
});
