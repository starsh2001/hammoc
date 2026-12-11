// @vitest-environment jsdom
/**
 * RU-10.2.2 v2 #28 (verify13 신규-A) — an unreadable known_marketplaces.json shows a
 * warning instead of the "no marketplaces registered — add one" empty state.
 */

import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessMarketplaceCatalogResponse } from '@hammoc/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../../../services/api/marketplaceApi', () => ({
  fetchMarketplaceCatalog: vi.fn(),
}));

import { MarketplacePanel } from '../MarketplacePanel';
import { fetchMarketplaceCatalog } from '../../../services/api/marketplaceApi';
import { useMarketplaceStore } from '../../../stores/marketplaceStore';

const mockedFetch = vi.mocked(fetchMarketplaceCatalog);
const empty: HarnessMarketplaceCatalogResponse = { marketplaces: [], entries: [], errors: [] };

describe('RU-10.2.2 v2 #28 — unreadable registry is not "no marketplaces"', () => {
  beforeEach(() => {
    useMarketplaceStore.getState().reset();
    mockedFetch.mockReset();
  });

  it.each(['parseError', 'unexpectedShape'] as const)('registryWarning %s → warning, no empty-state hint', async (reason) => {
    mockedFetch.mockResolvedValue({ ...empty, registryWarning: { reason } });
    render(<MarketplacePanel projectSlug="p" />);
    const banner = await screen.findByTestId('marketplace-registry-warning');
    expect(banner).toHaveTextContent(`harness.marketplace.registryWarning.reason.${reason}`);
    expect(screen.queryByText('harness.marketplace.empty')).toBeNull();
    expect(screen.queryByText('harness.marketplace.emptyHint')).toBeNull();
  });

  it('no registry file → the empty state as before, no warning', async () => {
    mockedFetch.mockResolvedValue(empty);
    render(<MarketplacePanel projectSlug="p" />);
    await waitFor(() => expect(screen.getByText('harness.marketplace.empty')).toBeInTheDocument());
    expect(screen.queryByTestId('marketplace-registry-warning')).toBeNull();
  });
});
