/**
 * SettingsPage Tests
 * [Source: Story 10.1 - Task 6]
 * Grouped-nav update: Global and Account are collapsible parents with
 * Claude/Codex subpages each (account has no page of its own — bare
 * /settings/account redirects to the Claude subpage).
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SettingsPage } from '../SettingsPage';

// Mock react-router-dom navigation
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// The account/global engine subpages are stubbed — their internals have their
// own suites; this file asserts the page-level nav/submenu composition.
vi.mock('../../components/settings/AccountSettingsSection', () => ({
  AccountSettingsSection: ({ reloginRequested }: { reloginRequested?: boolean }) => (
    <div data-testid="claude-account-block" data-relogin={String(!!reloginRequested)} />
  ),
}));
vi.mock('../../components/settings/CodexAccountSection', () => ({
  CodexAccountSection: () => <div data-testid="codex-account-block" />,
}));
vi.mock('../../components/settings/G2AccessorySection', () => ({
  G2AccessorySection: () => <div data-testid="g2-block" />,
}));
// Live/peak mount counter for the entry section — catches a second layout
// tree mounting the same section (CSS-hidden double render regression).
const claudeGlobalMounts = vi.hoisted(() => ({ live: 0, peak: 0 }));
vi.mock('../../components/settings/ClaudeGlobalSettingsSection', async () => {
  const { useEffect } = await import('react');
  return {
    ClaudeGlobalSettingsSection: () => {
      useEffect(() => {
        claudeGlobalMounts.live += 1;
        claudeGlobalMounts.peak = Math.max(claudeGlobalMounts.peak, claudeGlobalMounts.live);
        return () => {
          claudeGlobalMounts.live -= 1;
        };
      }, []);
      return <div data-testid="claude-global-block" />;
    },
  };
});
vi.mock('../../components/settings/CodexGlobalSettingsSection', () => ({
  CodexGlobalSettingsSection: () => <div data-testid="codex-global-block" />,
}));

// Layout choice is the page's single JS gate; tests flip it per case.
let mockIsMobile = false;
vi.mock('../../hooks/useIsMobile', () => ({
  useIsMobile: () => mockIsMobile,
}));

function settingsTree(initialRoute: string | { pathname: string; state?: unknown }) {
  return (
    <MemoryRouter initialEntries={[initialRoute]}>
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/:tab" element={<SettingsPage />} />
        <Route path="/settings/:tab/:sub" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderSettingsPage(initialRoute: Parameters<typeof settingsTree>[0] = '/settings') {
  return render(settingsTree(initialRoute));
}

/** Every element id in the rendered page must be unique. */
function expectUniqueIds(root: HTMLElement) {
  const ids = Array.from(root.querySelectorAll('[id]')).map((el) => el.id);
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
}

/** Body layout containers (the header's content-container excluded). */
function layoutContainers(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('.content-container')).filter(
    (el) => !el.closest('header'),
  );
}

/** A layout container must not depend on a CSS breakpoint to be visible. */
function expectNoCssDisplayGate(el: HTMLElement) {
  const tokens = el.className.split(/\s+/);
  expect(tokens).not.toContain('hidden');
  expect(tokens.filter((tok) => tok.startsWith('md:'))).toEqual([]);
}

describe('SettingsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsMobile = false;
    claudeGlobalMounts.live = 0;
    claudeGlobalMounts.peak = 0;
  });

  // TC-1: SettingsPage renders with title
  it('renders with "설정" title', () => {
    renderSettingsPage();
    expect(screen.getByText('설정')).toBeInTheDocument();
  });

  // TC-2: All section navigation items are displayed
  // Note: project settings section moved to project page tab (`/project/:slug/settings`)
  // and is no longer part of the global Settings page.
  it('displays all section navigation items', () => {
    renderSettingsPage();
    expect(screen.getAllByText('전역 설정').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('프로젝트 설정')).not.toBeInTheDocument();
    expect(screen.getAllByText('알림').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('계정 설정').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('도움말').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('만든이').length).toBeGreaterThanOrEqual(1);
  });

  // TC-3: Back button navigates to home
  it('navigates to home when back button is clicked', () => {
    renderSettingsPage();
    const backButton = screen.getByLabelText('뒤로 가기');
    fireEvent.click(backButton);
    expect(mockNavigate).toHaveBeenCalledWith(-1);
  });

  // TC-4: Section navigation click navigates to section
  it('navigates to section when nav item is clicked', () => {
    renderSettingsPage();
    // Click on "알림" in the desktop sidebar
    const notificationButtons = screen.getAllByText('알림');
    fireEvent.click(notificationButtons[0]);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/notifications');
  });

  // TC-5: URL parameter activates correct section
  it('activates notifications section when navigated to /settings/notifications', () => {
    renderSettingsPage('/settings/notifications');
    // The desktop sidebar should show the active section with font-medium
    const notificationButtons = screen.getAllByText('알림');
    const hasActiveStyle = notificationButtons.some(
      (btn) => btn.closest('button')?.className.includes('font-medium')
    );
    expect(hasActiveStyle).toBe(true);
  });

  // TC-6: Header uses CSS variable for background (supports theme switching)
  it('applies proper header classes', () => {
    renderSettingsPage();
    const header = screen.getByText('설정').closest('header');
    expect(header?.className).toContain('bg-[var(--bg-footer)]');
  });

  // ── Grouped nav: Global submenu ────────────────────────────────────────────
  it('global submenu is expanded on /settings (active group) and its children navigate', () => {
    renderSettingsPage();
    // Active group auto-opens: both engine children visible in the sidebar
    const claudeChild = screen.getAllByText('Claude 전역 설정')[0];
    expect(claudeChild).toBeInTheDocument();
    fireEvent.click(claudeChild);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/global/claude');
  });

  it('renders the Claude/Codex global subpages on their URLs', () => {
    renderSettingsPage('/settings/global/claude');
    expect(screen.getAllByTestId('claude-global-block').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('codex-global-block')).not.toBeInTheDocument();
  });

  it('renders the Codex global subpage on /settings/global/codex', () => {
    renderSettingsPage('/settings/global/codex');
    expect(screen.getAllByTestId('codex-global-block').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('claude-global-block')).not.toBeInTheDocument();
  });

  // ── Grouped nav: Account submenu ───────────────────────────────────────────
  it('clicking the account parent expands the submenu and lands on the Claude subpage', () => {
    renderSettingsPage();
    // Closed by default (active group is global)
    expect(screen.queryByText('Claude 계정 설정')).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByText('계정 설정')[0]);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/account/claude');
    expect(screen.getAllByText('Claude 계정 설정').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Codex 계정 설정').length).toBeGreaterThanOrEqual(1);
  });

  it('renders ONLY the Claude account block on /settings/account/claude', () => {
    renderSettingsPage('/settings/account/claude');
    expect(screen.getAllByTestId('claude-account-block').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('codex-account-block')).not.toBeInTheDocument();
  });

  it('renders ONLY the Codex account block on /settings/account/codex', () => {
    renderSettingsPage('/settings/account/codex');
    expect(screen.getAllByTestId('codex-account-block').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByTestId('claude-account-block')).not.toBeInTheDocument();
  });

  it('hands the banner\'s re-login request to the Claude account section, then clears it', () => {
    renderSettingsPage({ pathname: '/settings/account/claude', state: { relogin: true } });
    expect(screen.getByTestId('claude-account-block').dataset.relogin).toBe('true');
    // Left in the history entry, a reload or a Back visit would start another login.
    expect(mockNavigate).toHaveBeenCalledWith('/settings/account/claude', { replace: true, state: null });
  });

  it('asks for no re-login on a plain visit to the Claude account page', () => {
    renderSettingsPage('/settings/account/claude');
    expect(screen.getByTestId('claude-account-block').dataset.relogin).toBe('false');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  // ISSUE-193: Accessories is another pure expander, with a G2 subpage.
  it('clicking the accessories parent lands on the G2 subpage', () => {
    renderSettingsPage();
    fireEvent.click(screen.getAllByText('악세사리')[0]);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/accessories/g2');
  });

  it('bare /settings/accessories redirects to the G2 subpage and renders it', () => {
    renderSettingsPage('/settings/accessories');
    expect(screen.getAllByTestId('g2-block').length).toBeGreaterThanOrEqual(1);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/accessories/g2', { replace: true });
  });

  it('bare /settings/account redirects to the Claude subpage', () => {
    renderSettingsPage('/settings/account');
    // Interim render already shows the Claude subpage (no flash of anything else)
    expect(screen.getAllByTestId('claude-account-block').length).toBeGreaterThanOrEqual(1);
    expect(mockNavigate).toHaveBeenCalledWith('/settings/account/claude', { replace: true });
  });

  // TC-7: Mobile accordion toggle works
  it('toggles mobile accordion section', () => {
    mockIsMobile = true;
    renderSettingsPage();
    const header = document.getElementById('settings-section-notifications')!;
    expect(header).toBeInTheDocument();
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: '알림' })).not.toBeInTheDocument();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('region', { name: '알림' })).toBeInTheDocument();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: '알림' })).not.toBeInTheDocument();
  });

  // ── Single-layout render (BS-24) ───────────────────────────────────────────
  describe('single-layout render', () => {
    it('desktop renders only the sidebar layout, mounting the entry section once', () => {
      const { container } = renderSettingsPage('/settings/global/claude');
      expect(container.querySelectorAll('[id^="settings-section-"]')).toHaveLength(0);
      expect(container.querySelector('nav')).toBeInTheDocument();
      expect(screen.getAllByTestId('claude-global-block')).toHaveLength(1);
      expect(claudeGlobalMounts.peak).toBe(1);
      expectUniqueIds(container);
      const layouts = layoutContainers(container);
      expect(layouts).toHaveLength(1);
      expectNoCssDisplayGate(layouts[0]);
    });

    it('mobile renders only the accordion layout, mounting the entry section once', () => {
      mockIsMobile = true;
      const { container } = renderSettingsPage('/settings/global/claude');
      expect(container.querySelector('nav')).not.toBeInTheDocument();
      expect(document.getElementById('settings-section-global-claude')?.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getAllByTestId('claude-global-block')).toHaveLength(1);
      expect(claudeGlobalMounts.peak).toBe(1);
      expectUniqueIds(container);
      const layouts = layoutContainers(container);
      expect(layouts).toHaveLength(1);
      expectNoCssDisplayGate(layouts[0]);
    });

    it('keeps active section and open groups across a desktop → mobile → desktop round trip', () => {
      const { container, rerender } = renderSettingsPage('/settings/global/claude');
      // Open the account group in the sidebar (navigation is mocked, so the
      // active section stays global-claude).
      fireEvent.click(screen.getByText('계정 설정'));
      expect(screen.getByText('Codex 계정 설정')).toBeInTheDocument();

      mockIsMobile = true;
      rerender(settingsTree('/settings/global/claude'));
      expect(container.querySelector('nav')).not.toBeInTheDocument();
      expect(document.getElementById('settings-section-global-claude')?.getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById('settings-section-account')?.getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById('settings-section-account-codex')).toBeInTheDocument();
      expect(screen.getAllByTestId('claude-global-block')).toHaveLength(1);
      expectUniqueIds(container);

      mockIsMobile = false;
      rerender(settingsTree('/settings/global/claude'));
      expect(container.querySelector('nav')).toBeInTheDocument();
      expect(container.querySelectorAll('[id^="settings-section-"]')).toHaveLength(0);
      expect(screen.getByRole('heading', { level: 2, name: 'Claude 전역 설정' })).toBeInTheDocument();
      expect(screen.getByText('Codex 계정 설정')).toBeInTheDocument();
      expect(screen.getAllByTestId('claude-global-block')).toHaveLength(1);

      // Never two copies of the section at once across the whole trip.
      expect(claudeGlobalMounts.peak).toBe(1);
      expect(claudeGlobalMounts.live).toBe(1);
    });
  });
});
