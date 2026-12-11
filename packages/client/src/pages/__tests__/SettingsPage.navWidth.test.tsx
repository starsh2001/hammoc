/**
 * RU-13.2 v2 verify22 #30 — the desktop settings menu had no width of its own:
 * its nowrap labels sized it, so the selected label turning font-medium (or a
 * group opening onto a longer child label) widened the menu and pushed the
 * content sideways (268 ↔ 273px). The menu now has a fixed width and its labels
 * wrap inside it. jsdom does no layout, so this checks the structure.
 */
import { render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SettingsPage } from '../SettingsPage';

vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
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
  CodexGlobalSettingsSection: () => <div data-testid="codex-global-block" />,
}));

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings/:tab" element={<SettingsPage />} />
        <Route path="/settings/:tab/:sub" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SettingsPage desktop menu width (#30)', () => {
  it('has a fixed width that does not follow the selection', () => {
    const { container, unmount } = renderAt('/settings/global/claude');
    const nav = container.querySelector('nav');
    expect(nav).not.toBeNull();
    expect(nav!.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex-shrink-0', 'w-72']));
    const navClass = nav!.className;
    unmount();

    const other = renderAt('/settings/about').container.querySelector('nav');
    expect(other!.className).toBe(navClass);
  });

  it('lets labels wrap inside the menu instead of sizing it, aligned to the first line', () => {
    const { container } = renderAt('/settings/global/claude');
    const nav = container.querySelector('nav')!;
    // Groups are open here, so parent and child rows are both rendered.
    const buttons = Array.from(nav.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(10);
    expect(nav.querySelectorAll('.whitespace-nowrap').length).toBe(0);
    for (const b of buttons) {
      expect(b.className).toMatch(/\bitems-start\b/);
      expect(b.className).toMatch(/\btext-left\b/);
    }
  });
});
