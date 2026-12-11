/**
 * RU-06.1 v2 #21 — the refresh a login completion runs must describe the NEW credential, not
 * join a bootstrap fetch that started before the login wrote it (startup, a card refresh).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { AccountInfo } from '@hammoc/shared';

const { pending } = vi.hoisted(() => ({
  pending: [] as Array<(account: unknown) => void>,
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(() => ({
    initializationResult: () => new Promise((resolve) => {
      pending.push((account) => resolve({ account }));
    }),
    return: async () => undefined,
  })),
}));

// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

import { query } from '@anthropic-ai/claude-agent-sdk';
import { accountStorageService } from '../accountStorageService.js';
import { accountInfoService } from '../accountInfoService.js';

describe('accountInfoService.refresh — credential changed mid-fetch (RU-06.1 v2 #21)', () => {
  let tmpHome: string;
  const writeCredential = async (token: string) => {
    await fs.mkdir(path.join(tmpHome, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  };

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'acctinfo-ru061-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    vi.spyOn(accountStorageService, 'listAccounts').mockResolvedValue([]);
    vi.spyOn(accountStorageService, 'getLiveCredentialOwnerSlot').mockResolvedValue(null);
    vi.spyOn(accountStorageService, 'hasActiveCredential').mockResolvedValue(true);
    pending.length = 0;
    vi.mocked(query).mockClear();
    accountInfoService.clear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('starts a fresh fetch for the new login instead of joining the old one', async () => {
    await writeCredential('token-a');
    const startupFetch = accountInfoService.refresh();
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    // The login PTY writes B's credential; its completion refreshes.
    await writeCredential('token-b-after-login');
    const loginFetch = accountInfoService.refresh();
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    pending[1]({ email: 'b@example.com' });
    expect(await loginFetch).toEqual({ email: 'b@example.com' });

    // The pre-login fetch finishing last must not put A back on the card.
    pending[0]({ email: 'a@example.com' });
    await startupFetch;
    expect(accountInfoService.getCached().account).toEqual({ email: 'b@example.com' } satisfies Partial<AccountInfo>);
  });

  it('still shares one fetch between callers asking about the same credential', async () => {
    await writeCredential('token-a');
    const first = accountInfoService.refresh();
    const second = accountInfoService.refresh();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]({ email: 'a@example.com' });

    expect(await first).toEqual({ email: 'a@example.com' });
    expect(await second).toEqual({ email: 'a@example.com' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(vi.mocked(query).mock.calls[0][0].options?.pathToClaudeCodeExecutable).toBe('/bundled/claude');
  });
});
