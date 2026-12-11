/**
 * RU-08 v2 verify51 new-A (#49, the remaining branch) — on mobile the accordion decides which
 * settings area is on screen and a tap never changes the route, so a reader who opened
 * Account › Codex (or Claude) from bare /settings is still on route /settings. Turning the
 * phone to landscape (desktop layout) must keep drawing the area they were looking at — the
 * login in flight re-attaches (same code / typed text, no cancel) and the route follows —
 * instead of drawing the route's area (global settings) and reading the swap as "left".
 *
 * Real account sections and login screens; only their data sources are stubbed (the status /
 * account reads never answer — exactly the window in which the new section re-reads them).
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

let mockIsMobile = false;
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile }));

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}
/** The app's three settings routes (bare /settings included), as in App.tsx. */
function tree() {
  return (
    <MemoryRouter initialEntries={['/settings']}>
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

describe('SettingsPage — the accordion area survives mobile → desktop (RU-08 v2 verify51 #49)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    mockIsMobile = true;
  });

  it('Codex: opened from the accordion on /settings, the login keeps its code on the desktop layout', async () => {
    const view = render(tree());
    tap('tabs.account');
    tap('tabs.accountCodex');
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/settings$/);
    act(() => { useCodexLoginStore.getState().start(); });
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');

    mockIsMobile = false;
    view.rerender(tree());
    await nextTick();
    expect(screen.queryByTestId('global-section')).not.toBeInTheDocument();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/account/codex');
    expect(emitted('codex-auth:cancel')).toBe(0);
    expect(useCodexLoginStore.getState().phase).not.toBe('idle');

    mockIsMobile = true;
    view.rerender(tree());
    await nextTick();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(emitted('codex-auth:cancel')).toBe(0);
    expect(emitted('codex-auth:start')).toBe(1);
  });

  it('Claude: opened from the accordion on /settings, the typed code survives the desktop layout', async () => {
    const view = render(tree());
    tap('tabs.account');
    tap('tabs.accountClaude');
    act(() => { useClaudeLoginStore.getState().start(); });
    fire('auth:url', { url: 'https://claude.ai/oauth' });
    fire('auth:code-prompt');
    act(() => { useClaudeLoginStore.getState().setCode('abc-12'); });
    expect((screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement).value).toBe('abc-12');

    mockIsMobile = false;
    view.rerender(tree());
    await nextTick();
    expect(screen.queryByTestId('global-section')).not.toBeInTheDocument();
    expect((screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement).value).toBe('abc-12');
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/account/claude');
    expect(emitted('auth:cancel')).toBe(0);
    expect(emitted('auth:start')).toBe(1);
  });

  it('without a login, the area expanded on mobile is the one desktop draws; later navigation rules again', async () => {
    const view = render(tree());
    tap('tabs.account');
    tap('tabs.accountCodex');

    mockIsMobile = false;
    view.rerender(tree());
    await nextTick();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('tabs.accountCodex');
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/account/codex');

    // The carried area does not stick: a sidebar click moves the page as usual.
    fireEvent.click(screen.getByRole('button', { name: 'tabs.global' }));
    await nextTick();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/^tabs\.global$/);
    expect(screen.getByTestId('global-section')).toBeInTheDocument();
  });

  it('a collapsed accordion carries nothing: desktop draws the route area (and an abandoned login stays ended)', async () => {
    const view = render(tree());
    tap('tabs.account');
    tap('tabs.accountCodex');
    act(() => { useCodexLoginStore.getState().start(); });
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    tap('tabs.accountCodex'); // collapse — the login screen leaves
    await nextTick();
    expect(emitted('codex-auth:cancel')).toBe(1);

    mockIsMobile = false;
    view.rerender(tree());
    await nextTick();
    expect(screen.getByTestId('global-section')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/settings$/);
  });
});
