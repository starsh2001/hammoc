/**
 * RU-11.1.2 v2 verify17 — HookPanel:
 * - #40 (신규-A): a hook card's React key carries its source — the scope, and for a plugin
 *   hook the plugin that ships it. Two plugins whose hooks sit at the same event / group /
 *   hook position used to get the same key, so when a re-read list inserted a card ahead of
 *   them React left one stale plugin card on screen (one card more than the response).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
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
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts.count === 'number' ? `${key}:${opts.count}` : key,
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

/** Every card sits at the first hook of the first group of PreToolUse. */
function hook(command: string, overrides: Partial<HarnessHookCard>): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    config: { type: 'command', command },
    mtime: 'm1',
    enabled: true,
    ...overrides,
  };
}

const proj = () => hook('proj', {});
const local = () =>
  hook('local', { scope: 'local', absoluteFile: '/tmp/.claude/settings.local.json' });
const plugin = (command: string, pluginKey: string) =>
  hook(command, {
    scope: 'plugin',
    pluginKey,
    projectSlug: undefined,
    absoluteFile: `/plugins/${pluginKey}/hooks/hooks.json`,
  });

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(
    HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]]),
  ) as HarnessHookListResponse['cardsByEvent'];
  for (const c of cards) cardsByEvent[c.event].push(c);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {} };
}

function cardCommands(): string[] {
  return screen
    .getAllByRole('button', { name: 'harness.hook.cardOpen' })
    .map((el) => el.textContent ?? '');
}

describe('HookPanel — RU-11.1.2 v2 verify17', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('#40: a re-read list that inserts a card ahead of two plugins at the same position shows exactly the response', async () => {
    vi.mocked(listHooks).mockResolvedValue(
      listOf([proj(), plugin('pw', 'pw@m'), plugin('pd', 'pd@m')]),
    );
    await act(async () => {
      render(
        <MemoryRouter>
          <HookPanel projectSlug="slug" />
        </MemoryRouter>,
      );
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    });
    await waitFor(() => expect(cardCommands()).toHaveLength(3));

    // An outside change adds a local hook; the re-read puts it ahead of the plugin cards.
    vi.mocked(listHooks).mockResolvedValue(
      listOf([proj(), local(), plugin('pw', 'pw@m'), plugin('pd', 'pd@m')]),
    );
    await act(async () => {
      await useHarnessHookStore.getState().load('slug');
    });

    // One card per hook of the response — no stale plugin card left behind.
    expect(cardCommands()).toHaveLength(4);
    for (const command of ['proj', 'local', 'pw', 'pd']) {
      expect(screen.getAllByText(command, { exact: true })).toHaveLength(1);
    }
  });
});
