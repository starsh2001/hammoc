/**
 * RU-13.4 v2 #28: the two-snapshot comparison reads a capped restic call's reason the same way
 * every other capped caller does — a missing bucket named in the retry chatter is
 * `bucket-missing`, anything else is `network`.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { diffSnapshots } from '../backupAdminService.js';
import { resticService } from '../resticService.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

describe('diffSnapshots — a call cut off at the cap', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names a missing bucket out of the retry chatter', async () => {
    vi.spyOn(resticService, 'diff').mockResolvedValue({
      code: null,
      stdout: '',
      stderr: 'Load(<config/0000000000>, 0, 0) returned error, retrying after 1.2s: The specified bucket does not exist.',
      timedOut: true,
    });

    expect(await diffSnapshots('aaaa', 'bbbb')).toMatchObject({ ok: false, reason: 'bucket-missing' });
  });

  it('reports anything else as network', async () => {
    vi.spyOn(resticService, 'diff').mockResolvedValue({
      code: null,
      stdout: '',
      stderr: 'unable to open config file: Stat: 404 Not Found',
      timedOut: true,
    });

    expect(await diffSnapshots('aaaa', 'bbbb')).toMatchObject({ ok: false, reason: 'network' });
  });
});
