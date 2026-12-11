/**
 * RU-08 v2 verify50 new-A (#49) — the settings page draws one layout at a time (PC: menu +
 * content; under 768px: accordion), so crossing the boundary mid-login — resizing the window,
 * turning a phone — unmounts the account section and mounts a fresh one. The login in flight
 * must survive that: the same code on screen, no cancel to the server. Leaving the login for
 * another settings area still ends it.
 *
 * Real account sections and login screens; only their data sources are stubbed (the status /
 * account reads never answer — exactly the window in which the new section re-reads them).
 */

import { render, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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
vi.mock('../../components/settings/ClaudeGlobalSettingsSection', () => ({ ClaudeGlobalSettingsSection: () => null }));
vi.mock('../../components/settings/CodexGlobalSettingsSection', () => ({ CodexGlobalSettingsSection: () => null }));

let mockIsMobile = false;
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile }));

function tree(route: string) {
  return (
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/settings/:tab" element={<SettingsPage />} />
        <Route path="/settings/:tab/:sub" element={<SettingsPage />} />
        <Route path="/elsewhere" element={<div data-testid="elsewhere" />} />
      </Routes>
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

describe('SettingsPage — a login in flight survives the layout swap (RU-08 v2 #49)', () => {
  beforeEach(async () => {
    await settleLoginStores();
    vi.clearAllMocks();
    mockIsMobile = false;
  });

  it('Codex: PC → mobile → PC keeps the same code and sends no cancel', async () => {
    // Start the login from a section whose status says "signed out" — then the status re-read
    // never answers, as on a fresh section mount.
    const view = render(tree('/settings/account/codex'));
    // The section is still reading its status: no login yet → spinner only.
    expect(screen.queryByTestId('codex-user-code')).not.toBeInTheDocument();
    act(() => { useCodexLoginStore.getState().start(); });
    // The status-loading section now shows the running login (its screen mounted), the code lands.
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');

    mockIsMobile = true;
    view.rerender(tree('/settings/account/codex'));
    await nextTick();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');

    mockIsMobile = false;
    view.rerender(tree('/settings/account/codex'));
    await nextTick();
    expect(screen.getByTestId('codex-user-code')).toHaveTextContent('99AB-CDE9F');
    expect(emitted('codex-auth:cancel')).toBe(0);
    expect(emitted('codex-auth:start')).toBe(1);
  });

  it('Claude: the typed code survives PC → mobile and no cancel is sent', async () => {
    const view = render(tree('/settings/account/claude'));
    act(() => { useClaudeLoginStore.getState().start(); });
    fire('auth:url', { url: 'https://claude.ai/oauth' });
    fire('auth:code-prompt');
    const input = screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement;
    act(() => { useClaudeLoginStore.getState().setCode('abc-12'); });
    expect(input.value).toBe('abc-12');

    mockIsMobile = true;
    view.rerender(tree('/settings/account/claude'));
    await nextTick();

    expect((screen.getByPlaceholderText('loginFlow.code.placeholder') as HTMLInputElement).value).toBe('abc-12');
    expect(emitted('auth:cancel')).toBe(0);
    expect(emitted('auth:start')).toBe(1);
  });

  it('leaving the settings page mid-login still ends the login (both engines)', async () => {
    const view = render(tree('/settings/account/codex'));
    act(() => { useCodexLoginStore.getState().start(); });
    fire('codex-auth:url', { url: 'https://auth.openai.com/codex/device', userCode: '99AB-CDE9F' });

    view.rerender(tree('/settings/account/codex'));
    view.unmount();
    await nextTick();

    expect(emitted('codex-auth:cancel')).toBe(1);
    expect(useCodexLoginStore.getState().phase).toBe('idle');
    expect(useClaudeLoginStore.getState().phase).toBe('idle');
  });
});
