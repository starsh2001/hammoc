/**
 * RU-06.2 v2 #21 — the login and server-unreachable screens put the splash logo
 * (glow baked in for dark backgrounds) on the header-token tile instead of the
 * light page background. jsdom paints no pixels, so the halo itself is checked by
 * the Z sweep (Z-01-01 / Z-01-11); this pins the backdrop the fix relies on.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LoginPage } from '../../pages/LoginPage';
import { ServerUnreachableScreen } from '../ServerUnreachableScreen';
import { useAuthStore } from '../../stores/authStore';

vi.mock('../../services/api/auth', () => ({
  authApi: {
    login: vi.fn(),
    logout: vi.fn(),
    setup: vi.fn(),
    status: vi.fn(() => new Promise(() => {})),
  },
}));

function expectLogoOnHeaderTile() {
  const tile = screen.getByAltText('Hammoc').parentElement!;
  expect(tile).toHaveAttribute('data-testid', 'splash-logo');
  expect(tile).toHaveClass('bg-surface-header', 'dark:bg-surface-chrome', 'rounded-2xl');
}

describe('splash logo backdrop (RU-06.2 v2 #21)', () => {
  beforeEach(() => {
    useAuthStore.setState({ isPasswordConfigured: true, isLoading: false, isAuthenticated: false });
  });

  it('login screen puts the logo on the header-token tile', () => {
    render(<MemoryRouter><LoginPage /></MemoryRouter>);
    expectLogoOnHeaderTile();
  });

  it('server-unreachable screen puts the logo on the header-token tile', () => {
    render(<ServerUnreachableScreen />);
    expectLogoOnHeaderTile();
  });
});
