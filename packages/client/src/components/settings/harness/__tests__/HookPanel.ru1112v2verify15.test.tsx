/**
 * RU-11.1.2 v2 #38 (verify15 신규-B) — HookPanel: a hook card's ⋮ button tells assistive
 * technology whether its copy list is open; the list stays a plain button list (no menu role).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  HARNESS_HOOK_EVENTS,
  type HarnessHookCard,
  type HarnessHookListResponse,
} from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-router-dom', async (orig) => {
  const actual = await orig<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

import { listHooks } from '../../../../services/api/harnessHooksApi';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookPanel } from '../HookPanel';

const projectHook: HarnessHookCard = {
  scope: 'project',
  absoluteFile: '/tmp/.claude/settings.json',
  projectSlug: 'slug',
  event: 'Stop',
  groupIndex: 0,
  hookIndex: 0,
  disabledByBackup: false,
  config: { type: 'command', command: 'echo stop' },
  mtime: 'm1',
  enabled: true,
};

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  for (const c of cards) cardsByEvent[c.event].push(c);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {} };
}

const kebab = () => screen.getByRole('button', { name: 'harness.hook.copy.menuLabel' });

describe('HookPanel — RU-11.1.2 v2 #38 (verify15)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('the ⋮ button reports its list open and closed, and the list declares no menu role', async () => {
    vi.mocked(listHooks).mockResolvedValue(listOf([projectHook]));
    await act(async () => {
      render(<MemoryRouter><HookPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessHookStore.getState().isLoading).toBe(false));

    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('harness.hook.copy.toUser.label')).toBeInTheDocument();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(kebab());
    expect(kebab()).toHaveAttribute('aria-expanded', 'false');
  });
});
