/**
 * RU-06.1 v2 #18 — a credential replaced outside this server's switch/login paths (a terminal
 * `claude /login`, an engine writing its token back) must not keep being probed from the 5-minute
 * token cache, nor leave the previous account's usage standing as the current result.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs';

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/hammoc-ratelimit-ru061-${process.pid}`,
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  // Both shapes: the live credential store reads `os.homedir` off the default object.
  const homedir = () => tmpHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

import { rateLimitProbeService } from '../rateLimitProbeService.js';
import { accountStorageService } from '../accountStorageService.js';

const credentialsPath = nodePath.join(tmpHome, '.claude', '.credentials.json');
const writeToken = (token: string) =>
  nodeFs.writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: token } }));

describe('rateLimitProbeService — credential changed from outside (RU-06.1 v2 #18)', () => {
  beforeAll(() => {
    nodeFs.mkdirSync(nodePath.dirname(credentialsPath), { recursive: true });
  });

  afterAll(() => {
    nodeFs.rmSync(tmpHome, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('probes with the new token and drops the old account\'s result', async () => {
    vi.spyOn(accountStorageService, 'readCliIdentity').mockResolvedValue(null);
    const usedTokens: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      usedTokens.push(String((init.headers as Record<string, string>).Authorization).replace('Bearer ', ''));
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ five_hour: { utilization: 40, resets_at: 'r' } }) };
    }));

    writeToken('token-account-a');
    await rateLimitProbeService.probe();
    expect(rateLimitProbeService.getCachedResult()).not.toBeNull();

    // `claude /login` in a terminal: the file now holds B's longer token.
    writeToken('token-account-b-from-terminal');
    expect(rateLimitProbeService.hasOAuthCredentials()).toBe(true);
    // A's figures are not presented as B's in the meantime.
    expect(rateLimitProbeService.getCachedResult()).toBeNull();

    await rateLimitProbeService.probe();
    expect(usedTokens).toEqual(['token-account-a', 'token-account-b-from-terminal']);
  });
});
