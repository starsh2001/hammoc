/**
 * RU-11.1.2 v2 verify13 — HookPanel:
 * - #34 (신규-B): the "runs in parallel" badge counts, per card, the hooks of the same event
 *   from other sources that do run (Story 28.4 AC1(d)) — not every other card of the event.
 * - #35 (신규-C): a hook card's on/off control is a switch that says whether the hook is on.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, within } from '@testing-library/react';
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

let n = 0;
function hook(overrides: Partial<HarnessHookCard>): HarnessHookCard {
  n += 1;
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'Stop',
    groupIndex: 0,
    hookIndex: n,
    disabledByBackup: false,
    config: { type: 'command', command: `echo ${n}` },
    mtime: 'm1',
    enabled: true,
    ...overrides,
  };
}

const plugin = (pluginKey: string, extra: Partial<HarnessHookCard> = {}) =>
  hook({ scope: 'plugin', pluginKey, projectSlug: undefined, absoluteFile: `/plugins/${pluginKey}/hooks.json`, ...extra });

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  for (const c of cards) cardsByEvent[c.event].push(c);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {} };
}

async function renderPanel(cards: HarnessHookCard[]) {
  vi.mocked(listHooks).mockResolvedValue(listOf(cards));
  await act(async () => {
    render(
      <MemoryRouter>
        <HookPanel projectSlug="slug" />
      </MemoryRouter>,
    );
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessHookStore.getState().isLoading).toBe(false));
}

/** The badge text on the card whose command is `command`, or null. */
function badgeOf(command: string): string | null {
  const cardEl = screen.getByText(command).closest('[role="button"]') as HTMLElement;
  const badge = within(cardEl).queryByText(/harness\.hook\.parallelExecutionBadge/);
  return badge ? badge.textContent : null;
}

describe('HookPanel — RU-11.1.2 v2 verify13', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('#34: four Stop hooks of one plugin carry no "other sources" badge', async () => {
    await renderPanel([
      plugin('p@m', { config: { type: 'command', command: 'p1' } }),
      plugin('p@m', { config: { type: 'command', command: 'p2' } }),
      plugin('p@m', { config: { type: 'command', command: 'p3' } }),
      plugin('p@m', { config: { type: 'command', command: 'p4' } }),
    ]);
    for (const c of ['p1', 'p2', 'p3', 'p4']) expect(badgeOf(c)).toBeNull();
  });

  it('#34: hooks of one project file carry no badge either', async () => {
    await renderPanel([
      hook({ config: { type: 'command', command: 'a' } }),
      hook({ config: { type: 'command', command: 'b' } }),
    ]);
    expect(badgeOf('a')).toBeNull();
    expect(badgeOf('b')).toBeNull();
  });

  it('#34: one user hook and two hooks of a plugin — each card counts the running hooks of the other sources', async () => {
    await renderPanel([
      hook({ scope: 'user', projectSlug: undefined, absoluteFile: '/home/.claude/settings.json', config: { type: 'command', command: 'u' } }),
      plugin('p@m', { config: { type: 'command', command: 'p1' } }),
      plugin('p@m', { config: { type: 'command', command: 'p2' } }),
      // Neither runs: a turned-off project hook and a turned-off plugin's hook.
      hook({ disabledByBackup: true, enabled: false, config: { type: 'command', command: 'off' } }),
      plugin('q@m', { enabled: false, config: { type: 'command', command: 'q' } }),
    ]);
    expect(badgeOf('u')).toBe('harness.hook.parallelExecutionBadge_other:2');
    expect(badgeOf('p1')).toBe('harness.hook.parallelExecutionBadge_one');
    expect(badgeOf('p2')).toBe('harness.hook.parallelExecutionBadge_one');
    // A hook that does not run runs alongside nothing.
    expect(badgeOf('off')).toBeNull();
    expect(badgeOf('q')).toBeNull();
  });

  it('#35: the hook toggle is a switch whose name does not change with the state', async () => {
    await renderPanel([
      hook({ config: { type: 'command', command: 'on' } }),
      hook({ disabledByBackup: true, enabled: false, config: { type: 'command', command: 'off' } }),
    ]);
    const switches = screen.getAllByRole('switch', { name: 'harness.hook.toggle.switchLabel' });
    expect(switches).toHaveLength(2);
    const onCard = screen.getByText('on').closest('[role="button"]') as HTMLElement;
    const offCard = screen.getByText('off').closest('[role="button"]') as HTMLElement;
    expect(within(onCard).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(within(offCard).getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(within(onCard).getByRole('switch')).toHaveTextContent('harness.hook.toggle.on');
  });
});
