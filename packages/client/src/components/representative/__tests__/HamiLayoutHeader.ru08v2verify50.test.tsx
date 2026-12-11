/**
 * RU-08 v2 verify50 new-B (#50) — the Hami header's narrow-screen ⋮ menu is on the shared
 * Escape overlay stack, like the project header's: Escape closes it and the key is the menu's
 * (default prevented, never reaches the window — where a streaming chat would read it as a
 * stop request). A closed menu lets Escape pass.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected', reconnectAttempt: 0, lastError: null, connect: vi.fn() }),
}));
vi.mock('../../ConnectionStatusIndicator', () => ({ ConnectionStatusIndicator: () => null }));
vi.mock('../../LayoutToggleButton', () => ({ LayoutToggleButton: () => null }));
vi.mock('../../BrandLogo', () => ({ BrandLogo: () => null }));
vi.mock('../HamiSettingsDialog', () => ({ HamiSettingsDialog: () => null }));

import { HamiLayoutHeader } from '../HamiLayoutHeader';

describe('HamiLayoutHeader — Escape closes the ⋮ menu (RU-08 v2 #50)', () => {
  const windowKeys: KeyboardEvent[] = [];
  const onWindowKey = (e: KeyboardEvent) => windowKeys.push(e);

  afterEach(() => {
    window.removeEventListener('keydown', onWindowKey);
    windowKeys.length = 0;
  });

  function renderHeader() {
    window.addEventListener('keydown', onWindowKey);
    return render(
      <MemoryRouter>
        <HamiLayoutHeader projectSlug="res" />
      </MemoryRouter>,
    );
  }

  it('closes the open menu on Escape and keeps the key from the window', () => {
    renderHeader();
    fireEvent.click(document.querySelector('button[aria-haspopup="menu"]') as HTMLElement);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    const notCancelled = fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(notCancelled).toBe(false);
    expect(windowKeys).toHaveLength(0);
  });

  it('lets Escape through to the window while the menu is closed', () => {
    renderHeader();
    const notCancelled = fireEvent.keyDown(document, { key: 'Escape' });
    expect(notCancelled).toBe(true);
    expect(windowKeys).toHaveLength(1);
  });
});
