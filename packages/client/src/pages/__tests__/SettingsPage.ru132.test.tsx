/**
 * RU-13.2 v2 #12 — on mobile, a link inside a settings section that moves to
 * another settings page ("connect account" in the Codex global settings) opens
 * the target's accordion item, not just its group.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { SettingsPage } from '../SettingsPage';

vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => true }));
vi.mock('../../components/settings/AccountSettingsSection', () => ({
  AccountSettingsSection: () => <div data-testid="claude-account-block" />,
}));
vi.mock('../../components/settings/CodexAccountSection', () => ({
  CodexAccountSection: () => <div data-testid="codex-account-block" />,
}));
vi.mock('../../components/settings/ClaudeGlobalSettingsSection', () => ({
  ClaudeGlobalSettingsSection: () => <div data-testid="claude-global-block" />,
}));
vi.mock('../../components/settings/CodexGlobalSettingsSection', () => ({
  CodexGlobalSettingsSection: () => {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate('/settings/account/codex')}>connect codex</button>;
  },
}));

describe('SettingsPage mobile — in-section link to another settings page (#12)', () => {
  it('opens the target item and shows its content', () => {
    render(
      <MemoryRouter initialEntries={['/settings/global/codex']}>
        <Routes>
          <Route path="/settings/:tab/:sub" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(document.getElementById('settings-section-global-codex')?.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByText('connect codex'));

    expect(document.getElementById('settings-section-account-codex')?.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('codex-account-block')).toBeInTheDocument();
    expect(document.getElementById('settings-section-global-codex')?.getAttribute('aria-expanded')).toBe('false');
  });
});
