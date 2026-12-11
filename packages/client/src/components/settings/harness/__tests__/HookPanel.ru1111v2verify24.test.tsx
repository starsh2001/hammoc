/**
 * RU-11.1.1 v2 verify24 신규-A (verdict #41) — HookPanel: a hook card's ⋮ copy list
 * closes on Escape and on a press outside it, like the app's other menus.
 */

import { describe, it, vi, beforeEach, afterEach, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  HARNESS_HOOK_EVENTS,
  type HarnessHookCard,
  type HarnessHookListResponse,
} from '@hammoc/shared';
import { expectCopyMenuDismissal } from './copyMenuDismissal';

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

import { listHooks, copyHook } from '../../../../services/api/harnessHooksApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookPanel } from '../HookPanel';

function projectHook(hookIndex: number): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'Stop',
    groupIndex: 0,
    hookIndex,
    disabledByBackup: false,
    config: { type: 'command', command: `echo stop ${hookIndex}` },
    mtime: 'm1',
    enabled: true,
  };
}

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  for (const c of cards) cardsByEvent[c.event].push(c);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {} };
}

describe('HookPanel — RU-11.1.1 v2 verify24', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('new-A: the ⋮ copy list closes on Escape and on a press outside it', async () => {
    vi.mocked(listHooks).mockResolvedValue(listOf([projectHook(0), projectHook(1)]));
    vi.mocked(copyHook).mockRejectedValue(new ApiError(500, 'INTERNAL_ERROR', 'boom'));
    await act(async () => {
      render(<MemoryRouter><HookPanel projectSlug="slug" /></MemoryRouter>);
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(useHarnessHookStore.getState().isLoading).toBe(false));
    expectCopyMenuDismissal(() => screen.getAllByRole('button', { name: 'harness.hook.copy.menuLabel' }));
  });
});
