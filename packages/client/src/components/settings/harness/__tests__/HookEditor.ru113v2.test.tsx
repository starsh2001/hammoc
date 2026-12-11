/**
 * RU-11.3 v2 #5 regression tests — HookEditor "Move to local" of a shared hook is a move:
 * the dialog warns that teammates lose the hook, the original is found by content (as
 * "Overwrite" does, RU-11.1.2 #11) and named to the server by its current position and
 * file generation, and nothing is sent when it cannot be found exactly once.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HarnessHookCard, HarnessHookListResponse, HarnessHookReadResponse } from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key,
      i18n: { language: 'en', changeLanguage: () => Promise.resolve() },
    }),
  };
});

vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: vi.fn(),
  copyHook: vi.fn(),
  readHook: vi.fn(),
  createHook: vi.fn(),
  updateHook: vi.fn(),
  deleteHook: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalHook',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'k', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { listHooks, readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { routeToLocal } from '../../../../services/secretOnSharedRouter';
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedRoute = vi.mocked(routeToLocal);
const mockedList = vi.mocked(listHooks);

function card(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

function readOf(c: HarnessHookCard): HarnessHookReadResponse {
  return {
    source: c,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A' }] }),
    mtime: c.mtime,
    version: c.version,
    disabledByBackup: c.disabledByBackup,
  };
}

/** Opens the editor on `c`, types into the body and lets the refused save open the dialog. */
async function refuseSave(c: HarnessHookCard) {
  mockedRead.mockResolvedValue(readOf(c));
  mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json' }));
  const onClose = vi.fn();
  await act(async () => {
    render(<HookEditor card={c} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const user = userEvent.setup();
  await user.type(await screen.findByDisplayValue('echo A'), 'X');
  await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
  return { onClose, payload: useSecretOnSharedDialogStore.getState().payload! };
}

describe('HookEditor — RU-11.3 v2 #5 (move a shared hook to local)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
  });

  it('warns that teammates lose the hook, moves the original found by content at its current position, and closes', async () => {
    const { onClose, payload } = await refuseSave(card());
    expect(payload.consequenceKey).toBe('harness.tools.secretOnShared.moveHookConsequence');

    // An outside edit shifted the hook: it now sits at group 1 of a file at generation m9.
    mockedList.mockResolvedValue(
      listOf([card({ groupIndex: 0, config: { type: 'command', command: 'other' } }), card({ groupIndex: 1, mtime: 'm9', version: 'v9' })]),
    );
    mockedRoute.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      payload.onMoveToLocal();
    });
    await waitFor(() => expect(mockedRoute).toHaveBeenCalledTimes(1));
    expect(mockedRoute.mock.calls[0][0].card).toMatchObject({
      hookEvent: 'PreToolUse',
      hookScope: 'project',
      hookGroupIndex: 1,
      hookIndex: 0,
      expectedMtime: 'm9',
      expectedVersion: 'v9',
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it.each([
    ['gone', [] as HarnessHookCard[]],
    ['ambiguous', [card(), card({ groupIndex: 1 })]],
  ])('sends nothing and says so when the original is %s', async (_label, cards) => {
    const { onClose, payload } = await refuseSave(card());
    mockedList.mockResolvedValue(listOf(cards));
    await act(async () => {
      payload.onMoveToLocal();
    });
    expect(await screen.findByText('harness.tools.secretOnShared.routing.originalNotFound')).toBeInTheDocument();
    expect(mockedRoute).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a local card is saved where it is — no teammate warning, no search', async () => {
    const local = card({ scope: 'local', absoluteFile: '/tmp/.claude/settings.local.json' });
    const { onClose, payload } = await refuseSave(local);
    expect(payload.consequenceKey).toBeUndefined();
    mockedRoute.mockResolvedValueOnce({ ok: true });
    await act(async () => {
      payload.onMoveToLocal();
    });
    await waitFor(() => expect(mockedRoute).toHaveBeenCalledTimes(1));
    // No search before the save (the list read after it is the panel's reload).
    const routedAt = mockedRoute.mock.invocationCallOrder[0];
    expect(mockedList.mock.invocationCallOrder.filter((n) => n < routedAt)).toEqual([]);
    expect(mockedRoute.mock.calls[0][0].card).toMatchObject({ hookScope: 'local', hookGroupIndex: 0, expectedMtime: 'm1' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
