/**
 * RU-06.1 v2 #19 — a Claude CLI installed while the server runs must be found without a restart.
 * The failed lookup used to be cached for the life of the process.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

const { lookup } = vi.hoisted(() => ({
  lookup: { installedAt: null as string | null },
}));

vi.mock('child_process', () => ({
  // `where claude` / `which claude`: fails until the CLI is "installed".
  execSync: vi.fn(() => {
    if (!lookup.installedAt) throw new Error('not found');
    return `${lookup.installedAt}\n`;
  }),
  exec: vi.fn(),
}));

vi.mock('util', () => ({
  promisify: () => async () => ({ stdout: '2.1.0\n', stderr: '' }),
}));

vi.mock('fs', () => ({
  existsSync: (p: string) => lookup.installedAt !== null && p === lookup.installedAt,
}));

vi.mock('fs/promises', () => ({
  stat: async () => ({ size: 1, mtimeMs: 1 }),
  readFile: async () => { throw new Error('ENOENT'); },
}));

import { CliService } from '../cliService.js';

describe('CliService — CLI installed after startup (RU-06.1 v2 #19)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the CLI once it appears, without a server restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-26T00:00:00Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const service = new CliService();

    expect(await service.checkCliInstalled()).toBe(false);

    lookup.installedAt = '/usr/local/bin/claude';
    vi.setSystemTime(new Date('2026-10-26T00:01:00Z'));

    expect(await service.checkCliInstalled()).toBe(true);
  });
});
