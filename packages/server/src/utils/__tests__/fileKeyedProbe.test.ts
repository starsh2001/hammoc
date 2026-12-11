/**
 * fileKeyedProbe — a slow probe (a CLI `--version`, `login status`) reused while
 * the files it depends on are unchanged, re-run as soon as one of them changes,
 * appears or disappears, and never remembered when the run was indeterminate.
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { performance } from 'perf_hooks';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fileKeyedProbe } from '../fileKeyedProbe.js';

describe('fileKeyedProbe', () => {
  let dir: string;
  let binary: string;
  let credential: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-keyed-probe-'));
    binary = path.join(dir, 'tool.exe');
    credential = path.join(dir, 'auth.json');
    await fs.writeFile(binary, 'v1');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reuses the answer while the files are unchanged', async () => {
    const probe = vi.fn(async () => 'tool 1.0');
    const read = fileKeyedProbe(() => [binary], probe);

    expect(await read()).toBe('tool 1.0');
    expect(await read()).toBe('tool 1.0');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('probes again once a file changes', async () => {
    let version = 'tool 1.0';
    const probe = vi.fn(async () => version);
    const read = fileKeyedProbe(() => [binary], probe);
    await read();

    version = 'tool 2.0';
    await fs.writeFile(binary, 'v2 — a different size');
    expect(await read()).toBe('tool 2.0');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('probes again when a file appears or disappears (a login writes auth.json, a logout removes it)', async () => {
    let loggedIn = false;
    const probe = vi.fn(async () => loggedIn);
    const read = fileKeyedProbe(() => [binary, credential], probe);
    expect(await read()).toBe(false);

    loggedIn = true;
    await fs.writeFile(credential, '{}');
    expect(await read()).toBe(true);

    loggedIn = false;
    await fs.rm(credential);
    expect(await read()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('does not keep an indeterminate run', async () => {
    const probe = vi.fn<() => Promise<boolean | undefined>>()
      .mockResolvedValueOnce(undefined) // e.g. timed out under load
      .mockResolvedValueOnce(true);
    const read = fileKeyedProbe(() => [binary], probe);

    expect(await read()).toBeUndefined();
    expect(await read()).toBe(true);
    expect(await read()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('probes again once maxAgeMs passes, files unchanged (truth that may live outside the files)', async () => {
    let elapsed = 1_000_000;
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    try {
      const probe = vi.fn(async () => true);
      const read = fileKeyedProbe(() => [binary], probe, { maxAgeMs: 15_000 });

      await read();
      elapsed += 14_000;
      await read();
      expect(probe).toHaveBeenCalledTimes(1);

      elapsed += 2_000;
      await read();
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      monotonic.mockRestore();
    }
  });

  it('a wall clock set back does not stretch maxAgeMs', async () => {
    let elapsed = 1_000_000;
    let wall = Date.UTC(2026, 9, 7, 12);
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => wall);
    try {
      const probe = vi.fn(async () => true);
      const read = fileKeyedProbe(() => [binary], probe, { maxAgeMs: 15_000 });

      await read();
      wall -= 60 * 60_000; // the system clock is set back an hour
      elapsed += 16_000;
      await read();
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      monotonic.mockRestore();
      clock.mockRestore();
    }
  });

  it('forget() drops the kept answer and disowns a run in flight', async () => {
    let answer = 'logged in';
    let release = (): void => {};
    const probe = vi.fn()
      .mockImplementationOnce(async () => answer)
      .mockImplementationOnce(() => {
        const seen = answer; // this run read the state before the change below
        return new Promise<string>((resolve) => { release = () => resolve(seen); });
      })
      .mockImplementation(async () => answer);
    const read = fileKeyedProbe(() => [binary], probe);

    expect(await read()).toBe('logged in');
    read.forget();
    const inFlight = read();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    read.forget(); // e.g. a logout completed meanwhile
    answer = 'logged out';
    release();
    expect(await inFlight).toBe('logged in');

    // The disowned run's answer was not kept: the next call probes and sees the change.
    expect(await read()).toBe('logged out');
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('shares one run between concurrent callers', async () => {
    let release = (_v: string): void => {};
    const probe = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const read = fileKeyedProbe(() => [binary], probe);

    const a = read();
    const b = read();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    release('tool 1.0');
    expect(await Promise.all([a, b])).toEqual(['tool 1.0', 'tool 1.0']);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
