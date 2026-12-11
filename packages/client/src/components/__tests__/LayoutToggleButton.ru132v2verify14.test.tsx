/**
 * RU-13.2 v2 verify13 #22 — the layout toggle takes its colours from the header
 * it sits on: white glyphs on the always-dark chrome (default), the back
 * button's grey on the settings page header, which is light in light themes.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LayoutToggleButton } from '../LayoutToggleButton';
import { SettingsPage } from '../../pages/SettingsPage';

vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../settings/HelpSection', () => ({ HelpSection: () => <div data-testid="help-block" /> }));

const toggle = () => screen.getByRole('button', { name: '넓은 레이아웃으로 전환' });

describe('LayoutToggleButton surface colours (#22)', () => {
  it('defaults to the dark-chrome colours', () => {
    render(<LayoutToggleButton />);
    expect(toggle()).toHaveClass('text-white/80');
  });

  it('the settings page header uses the light-header colours', () => {
    render(
      <MemoryRouter initialEntries={['/settings/help']}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(toggle()).not.toHaveClass('text-white/80');
    expect(toggle()).not.toHaveClass('hover:bg-white/10');
    expect(toggle()).toHaveClass('text-gray-700');
  });
});
