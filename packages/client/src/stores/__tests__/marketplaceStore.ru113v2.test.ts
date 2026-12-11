/**
 * RU-11.3 v2 #19 — a catalog read answered after a newer one (another project,
 * or a later external change) does not replace the current install state.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessMarketplaceCatalogResponse } from '@hammoc/shared';

vi.mock('../../services/api/marketplaceApi', () => ({ fetchMarketplaceCatalog: vi.fn() }));

import { fetchMarketplaceCatalog } from '../../services/api/marketplaceApi';
import { useMarketplaceStore } from '../marketplaceStore';

const mockedFetch = vi.mocked(fetchMarketplaceCatalog);

function catalog(installed: boolean): HarnessMarketplaceCatalogResponse {
  return {
    entries: [{ key: 'c7@m', name: 'c7', marketplace: 'm', pluginType: 'external-mcp', installed }],
    marketplaces: ['m'],
    errors: [],
  } as HarnessMarketplaceCatalogResponse;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  mockedFetch.mockReset();
  useMarketplaceStore.getState().reset();
});

describe('#19 — catalog reads out of order', () => {
  it("the project left behind does not set this project's install state", async () => {
    const a = deferred<HarnessMarketplaceCatalogResponse>();
    mockedFetch.mockImplementationOnce(() => a.promise).mockResolvedValueOnce(catalog(false));
    const loadA = useMarketplaceStore.getState().load('a');
    await useMarketplaceStore.getState().load('b');
    a.resolve(catalog(true));
    await loadA;
    expect(useMarketplaceStore.getState().entries[0].installed).toBe(false);
    expect(useMarketplaceStore.getState().lastProjectSlug).toBe('b');
  });

  it('a read from before an install does not undo the newer read', async () => {
    mockedFetch.mockResolvedValueOnce(catalog(false));
    await useMarketplaceStore.getState().load('p');
    const early = deferred<HarnessMarketplaceCatalogResponse>();
    mockedFetch.mockImplementationOnce(() => early.promise).mockResolvedValueOnce(catalog(true));
    const ev = { scope: 'user' as const, path: 'plugins/installed_plugins.json', type: 'modified' as const };
    useMarketplaceStore.getState().handleExternalChange(ev);
    await useMarketplaceStore.getState().load('p');
    early.resolve(catalog(false));
    await vi.waitFor(() => expect(mockedFetch).toHaveBeenCalledTimes(3));
    await Promise.resolve();
    expect(useMarketplaceStore.getState().entries[0].installed).toBe(true);
  });
});
