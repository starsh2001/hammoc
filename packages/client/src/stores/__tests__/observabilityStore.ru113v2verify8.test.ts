/**
 * RU-11.3 v2 #30 — the session filters travel from the store through the API
 * to the query string, and the answer's session choices land in the store.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/api/client', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
}));

import { useObservabilityStore } from '../observabilityStore';
import { api } from '../../services/api/client';

const sessions = [{ sessionId: 's1', lastCallAt: 1, callCount: 2 }];

beforeEach(() => {
  vi.clearAllMocks();
  useObservabilityStore.getState().reset();
  vi.mocked(api.get).mockResolvedValue({ aggregates: [], timeline: [], facets: [], sessions });
});

describe('RU-11.3 v2 #30 — session filters in the store', () => {
  it('recentSessions reaches the query string and the sessions are kept', async () => {
    await useObservabilityStore.getState().loadMcpCalls('proj');
    expect(useObservabilityStore.getState().sessions).toEqual(sessions);

    useObservabilityStore.getState().setFilter({ recentSessions: 5, sessionId: undefined });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.get).mock.calls[1][0]).toContain('recentSessions=5');
    expect(vi.mocked(api.get).mock.calls[1][0]).not.toContain('sessionId=');
  });

  it('switching to one session drops recentSessions from the query', async () => {
    await useObservabilityStore.getState().loadMcpCalls('proj');
    useObservabilityStore.getState().setFilter({ recentSessions: 5 });
    useObservabilityStore.getState().setFilter({ sessionId: 's1', recentSessions: undefined });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(3));
    const url = vi.mocked(api.get).mock.calls[2][0] as string;
    expect(url).toContain('sessionId=s1');
    expect(url).not.toContain('recentSessions');
  });

  it('reset clears the session choices', async () => {
    await useObservabilityStore.getState().loadMcpCalls('proj');
    useObservabilityStore.getState().reset();
    expect(useObservabilityStore.getState().sessions).toEqual([]);
  });
});
