/**
 * RU-08 v2 verify52 new-A (#49, the desktop → mobile direction) — the area desktop draws must
 * be the area the mobile accordion shows after the swap. The accordion draws its own state
 * (expanded section + open groups), which can drift from the desktop body while on desktop:
 *   ㉮ the accordion was collapsed on mobile (route unchanged) before widening, or
 *   ㉯ the sidebar group header was clicked on desktop (submenu collapsed, body unchanged).
 * Either way a login in flight on desktop used to find no mount point on mobile, read as
 * "left" and got cancelled.
 *
 * Real account sections and login screens; only their data sources are stubbed (same harness
 * as SettingsPage.ru08v2verify51.test.tsx).
 */

import { render, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { settleLoginStores } from '../../test-utils/loginStores';
import { SettingsPage } from '../SettingsPage';
import { useClaudeLoginStore, useCodexLoginStore } from '../../stores/loginFlowStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));

const { listeners, mockSocket } = vi.hoisted(() => {
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const mockSocket = {
    connected: true,
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { (listeners[event] ??= []).push(cb); }),
    off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      listeners[event] = (listeners[event] ?? []).filter((h) => h !== cb);
    }),
    emit: vi.fn(),
    timeout: () => ({ emit: vi.fn() }),
  };
  return { listeners, mockSocket };
});
vi.mock('../../services/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/socket')>()),
  getSocket: () => mockSocket,
}));

const { never } = vi.hoisted(() => ({ never: () => new Promise<never>(() => {}) }));
vi.mock('../../services/api/account', () => ({
  accountApi: { get: vi.fn(never), getUsage: vi.fn(never), refresh: vi.fn(never), refreshUsage: vi.fn(never) },
}));
vi.mock('../../services/api/accountsApi', () => ({
  accountsApi: { list: vi.fn(never), switch: vi.fn(never), remove: vi.fn(never), reconcile: vi.fn(never) },
}));
vi.mock('../../services/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api/client')>()),
  api: { get: vi.fn(never), post: vi.fn(never) },
}));
vi.mock('../../hooks/useCodexStatus', () => ({
  useCodexStatus: () => ({ codexStatus: null, isLoading: true, error: null, refetch: vi.fn(), install: vi.fn(), isReady: false }),
}));
vi.mock('../../components/settings/GlobalSettingsSection', () => ({
  GlobalSettingsSection: () => <div data-testid="global-section" />,
}));
vi.mock('../../components/settings/ClaudeGlobalSettingsSection', () => ({ ClaudeGlobalSettingsSection: () => null }));
vi.mock('../../components/settings/CodexGlobalSettingsSection', () => ({ CodexGlobalSettingsSection: () => null }));
vi.mock('../../components/settings/BackupSettingsSection', () => ({
  BackupSettingsSection: () => <div data-testid="backup-section" />,
}));

let mockIsMobile = false;
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile }));

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}
/** The app's three settings routes (bare /settings included), as in App.tsx. */
function tree(initial: string) {
  return (
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/:tab" element={<SettingsPage />} />
        <Route path="/settings/:tab/:sub" element={<SettingsPage />} />
      </Routes>
      <Where />
    </MemoryRouter>
  );
}
function fire(event: string, data?: unknown) {
  act(() => { for (const h of listeners[event] ?? []) h(data); });
}
async function nextTick() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const emitted = (event: string) => mockSocket.emit.mock.calls.filter(([e]) => e === event).length;
const tap = (label: string) => fireEvent.click(screen.getByRole('button', { name: label }));

describe('SettingsPage — the desktop area survives desktop → mobile (RU-08 v2 verify52 #49)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
  });

  it('㉮ Codex: accordion collapsed on mobile, login started on desktop, the code stays on mobile', async () => {
    mockIsMobile = true;
    const view = render(tree('/settings/account/codex'));
    tap('tabs.accountCodex'); // collapse — the route stays /settings/account/codex
    await nextTick();

    mockIsMobile = false;
    view.rerender(tree('/settings/account/codex'));
    await nextTick();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('tabs.accountCodex');
    act(() => { useCodexLoginStore.getState().start(); });
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');

    mockIsMobile = true;
    view.rerender(tree('/settings/account/codex'));
    await nextTick();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(emitted('codex-auth:cancel')).toBe(0);
    expect(useCodexLoginStore.getState().phase).not.toBe('idle');
    expect(emitted('codex-auth:start')).toBe(1);
  });

  it('㉯ Codex: the sidebar group collapsed during a desktop login, the code stays on mobile', async () => {
    mockIsMobile = false;
    const view = render(tree('/settings/account/codex'));
    act(() => { useCodexLoginStore.getState().start(); });
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    tap('tabs.account'); // collapses the submenu only — body unchanged
    expect(screen.getByRole('button', { name: 'tabs.account' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');

    mockIsMobile = true;
    view.rerender(tree('/settings/account/codex'));
    await nextTick();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(emitted('codex-auth:cancel')).toBe(0);
    expect(useCodexLoginStore.getState().phase).not.toBe('idle');
  });

  it('㉯ Claude: the sidebar group collapsed during a desktop login, the typed code stays on mobile', async () => {
    mockIsMobile = false;
    const view = render(tree('/settings/account/claude'));
    act(() => { useClaudeLoginStore.getState().start(); });
    fire('auth:url', { url: 'https://claude.ai/oauth' });
    fire('auth:code-prompt');
    act(() => { useClaudeLoginStore.getState().setCode('abc-12'); });
    tap('tabs.account');
    expect((screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement).value).toBe('abc-12');

    mockIsMobile = true;
    view.rerender(tree('/settings/account/claude'));
    await nextTick();
    expect((screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement).value).toBe('abc-12');
    expect(emitted('auth:cancel')).toBe(0);
    expect(emitted('auth:start')).toBe(1);
  });

  it('without a login, the area desktop drew is the one expanded on mobile', async () => {
    mockIsMobile = true;
    const view = render(tree('/settings/backup'));
    tap('tabs.backup'); // collapse on mobile
    expect(screen.queryByTestId('backup-section')).not.toBeInTheDocument();

    mockIsMobile = false;
    view.rerender(tree('/settings/backup'));
    await nextTick();
    expect(screen.getByTestId('backup-section')).toBeInTheDocument();

    mockIsMobile = true;
    view.rerender(tree('/settings/backup'));
    await nextTick();
    expect(screen.getByTestId('backup-section')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'tabs.backup' })).toHaveAttribute('aria-expanded', 'true');
  });
});
