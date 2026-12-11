/**
 * SR-A v2 #19 — a usage response requested with one account's token, landing after an outside
 * login (a terminal `claude /login`) replaced the credential, must not be cached or presented as
 * the new account's usage.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs';

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/hammoc-ratelimit-srav2-${process.pid}`,
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const homedir = () => tmpHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

import { rateLimitProbeService } from '../rateLimitProbeService.js';
import { accountStorageService } from '../accountStorageService.js';

const credentialsPath = nodePath.join(tmpHome, '.claude', '.credentials.json');
const writeToken = (token: string) =>
  nodeFs.writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: token } }));

describe('rateLimitProbeService — outside login while a probe is in flight (SR-A v2 #19)', () => {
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

  it('drops the previous account\'s late answer instead of caching it as the current usage', async () => {
    vi.spyOn(accountStorageService, 'readCliIdentity').mockResolvedValue(null);
    writeToken('token-account-a');
    vi.stubGlobal('fetch', vi.fn(async () => {
      // The answer is on its way back when the terminal login replaces the credential.
      writeToken('token-account-b-from-a-terminal-login');
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ five_hour: { utilization: 97, resets_at: 'r' } }) };
    }));

    const result = await rateLimitProbeService.probe();

    expect(result).toBeNull();
    expect(rateLimitProbeService.getCachedResult()).toBeNull();
  });
});
