/**
 * RU-10.2.2 v2 verdict regression #14 — an exact count is filed under the hash of the text
 * the server counted; a different hash means the list is stale and is reloaded.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/api/observabilityApi', () => ({
  fetchMcpCalls: vi.fn(),
  fetchTokenAttribution: vi.fn(),
  fetchExactCount: vi.fn(),
  fetchTokenizerPref: vi.fn(),
  saveTokenizerPref: vi.fn(),
}));

import { useObservabilityStore } from '../observabilityStore';
import * as api from '../../services/api/observabilityApi';
import type { TokenAttributionItem } from '@hammoc/shared';

const staleItem: TokenAttributionItem = {
  kind: 'claudeMd-project',
  label: 'CLAUDE.md',
  path: '/p/CLAUDE.md',
  bytes: 40,
  approxTokens: 10,
  contentHash: 'hash-of-A',
};

beforeEach(() => {
  vi.clearAllMocks();
  useObservabilityStore.getState().reset();
});

describe('RU-10.2.2 v2 #14 — requestExactCount', () => {
  it('files the count under the counted hash, never the stale one, and reloads the list', async () => {
    vi.mocked(api.fetchExactCount).mockResolvedValue({ tokens: 77, cached: false, contentHash: 'hash-of-B' });
    vi.mocked(api.fetchTokenAttribution).mockResolvedValue({
      items: [{ ...staleItem, bytes: 60, approxTokens: 15, contentHash: 'hash-of-B' }],
    } as Awaited<ReturnType<typeof api.fetchTokenAttribution>>);

    await useObservabilityStore.getState().requestExactCount('proj', staleItem);

    const s = useObservabilityStore.getState();
    expect(s.exactByHash['hash-of-A']).toBeUndefined();
    expect(s.exactByHash['hash-of-B']).toMatchObject({ tokens: 77 });
    expect(s.exactPending['hash-of-A']).toBe(false);
    expect(api.fetchTokenAttribution).toHaveBeenCalledWith('proj');
  });

  it('a matching hash is filed as before, with no reload', async () => {
    vi.mocked(api.fetchExactCount).mockResolvedValue({ tokens: 12, cached: true, contentHash: 'hash-of-A' });
    await useObservabilityStore.getState().requestExactCount('proj', staleItem);
    expect(useObservabilityStore.getState().exactByHash['hash-of-A']).toMatchObject({ tokens: 12 });
    expect(api.fetchTokenAttribution).not.toHaveBeenCalled();
  });
});
