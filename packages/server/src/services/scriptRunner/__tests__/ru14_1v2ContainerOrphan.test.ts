/**
 * RU-14.1 v2 verdict #12 — a container stuck in a synchronous runaway ends
 * when its host dies (docs/code-review/RU-14.1.verdict.v2.md). The busy
 * isolate blocks the container's event loop, so its 'disconnect' handler
 * never runs and nothing else would ever end it (on POSIX — a reparented
 * child lives on). A stand-in host forks the real container entry, starts
 * `for (;;) {}`, and exits.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ISOLATE_NODE_FLAGS } from '../policy.js';
import { waitFor } from './testUtils.js';

const serverDir = fileURLToPath(new URL('../../../..', import.meta.url));
const containerEntry = fileURLToPath(new URL('../containerRuntime.ts', import.meta.url));

const HOST = `
const { fork } = require('node:child_process');
const [entry, flags, cwd] = [process.argv[2], JSON.parse(process.argv[3]), process.argv[4]];
// On Windows libuv puts every non-detached child into a kill-on-close job, so
// a dying host takes its containers along; POSIX only reparents them. The
// detached fork reproduces the POSIX outcome on Windows too.
const c = fork(entry, [], { execArgv: flags, cwd, detached: process.platform === 'win32', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
let beat = false;
c.on('message', (m) => {
  if (m && m.type === 'heartbeat' && !beat) {
    beat = true;
    // Let the script enter its runaway, then die without killing the container.
    setTimeout(() => { process.stdout.write(String(c.pid)); process.exit(0); }, 700);
  }
});
c.send({ type: 'start', source: 'for (;;) {}', heartbeatIntervalMs: 200 });
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('v2 #12 — a runaway container does not outlive its host', () => {
  it('the container ends after the host process exits', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hs-orphan-'));
    const hostFile = join(dir, 'host.cjs');
    writeFileSync(hostFile, HOST, 'utf8');
    let pid = 0;
    try {
      const host = spawn(
        process.execPath,
        [hostFile, containerEntry, JSON.stringify([...ISOLATE_NODE_FLAGS, '--import', 'tsx']), serverDir],
        { cwd: serverDir, stdio: ['ignore', 'pipe', 'inherit'] },
      );
      let out = '';
      host.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      await new Promise<void>((resolve) => host.once('exit', () => resolve()));
      pid = Number(out.trim());
      expect(pid).toBeGreaterThan(0);
      expect(await waitFor(() => !alive(pid), 10_000)).toBe(true);
    } finally {
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
