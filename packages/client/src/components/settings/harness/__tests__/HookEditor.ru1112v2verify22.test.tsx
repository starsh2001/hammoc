/**
 * RU-11.1.2 v2 #44 (verify22 잔여) — HookEditor: the edited hook deleted outside while a later hook of
 * its group moves up into its old position is not taken for the edited hook: the group shrank, so
 * no single target is left. A hook changed in place keeps its group size and is still the disk
 * version; the group size followed is the one last seen (reload, the panel list).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  HarnessHookCard,
  HarnessHookListResponse,
  HarnessHookReadResponse,
  HarnessHookUpdateResponse,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('react-i18next', async (orig) => {
  const actual = await orig<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        return opts && typeof opts === 'object' && opts.defaultValue ? String(opts.defaultValue) : key;
      },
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
import { ApiError } from '../../../../services/api/client';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedList = vi.mocked(listHooks);

/** A hook list whose PreToolUse column holds `cards`. */
function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

function sampleCard(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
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


function readOf(card: HarnessHookCard, command: string): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: { type: 'command', command },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command }] }),
    mtime: card.mtime,
    version: card.version,
    disabledByBackup: false,
  };
}

function written(mtime: string, extra: Partial<HarnessHookUpdateResponse> = {}): HarnessHookUpdateResponse {
  return { success: true, mtime, version: `${mtime}-v`, ...extra };
}

// A hook of the PreToolUse group 0 as the list now has it, in a group of `size` hooks.
const hook = (hookIndex: number, command: string, size: number) =>
  sampleCard({ hookIndex, groupHookCount: size, config: { type: 'command', command }, mtime: 'm5', version: 'v5' });
const readAt = (hookIndex: number, command: string): HarnessHookReadResponse => readOf(hook(hookIndex, command, 0), command);

/** Opens B (0/1 of group [A, B, C]); its next auto-save is refused and `reads` answer the disk reads. */
async function openOnBAndRefuse(...reads: HarnessHookReadResponse[]) {
  const card = sampleCard({ hookIndex: 1, groupHookCount: 3, config: { type: 'command', command: 'echo B' } });
  mockedRead.mockResolvedValueOnce(readOf(card, 'echo B'));
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const body = await screen.findByDisplayValue('echo B');
  refuseNextSave(...reads);
  fireEvent.change(body, { target: { value: 'echo B2' } });
  return body;
}

function refuseNextSave(...reads: HarnessHookReadResponse[]) {
  mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
  for (const r of reads) mockedRead.mockResolvedValueOnce(r);
}

describe('HookEditor — RU-11.1.2 v2 verify22 #44', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('B deleted outside, C moved up into its position: C is not shown as B — no single target, nothing to reload or write', async () => {
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo A', 2), hook(1, 'echo C', 2)]));
    await openOnBAndRefuse(readAt(1, 'echo C'));
    await screen.findByText('harness.hook.editor.staleTargetMissing');
    expect(screen.queryByRole('button', { name: 'harness.hook.editor.staleReload' })).toBeNull();
    expect(screen.queryByDisplayValue('echo C')).toBeNull();
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('B changed outside in place (its group keeps its size): that version is the disk version, reloaded there', async () => {
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo A', 3), hook(1, 'echo B-outside', 3), hook(2, 'echo C', 3)]));
    const body = await openOnBAndRefuse(readAt(1, 'echo B-outside'));
    await screen.findByText('harness.hook.editor.staleBanner');
    expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleReload' }));
    expect(screen.getByDisplayValue('echo B-outside')).toBeTruthy();
    mockedUpdate.mockResolvedValueOnce(written('m9'));
    fireEvent.change(body, { target: { value: 'echo B3' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 0, hookIndex: 1 });
  });

  it('"Reload" after A was deleted takes the group size found with B: a later change of B in place is still B', async () => {
    // A deleted: B found at 0/0 in a group of 2 and reloaded there.
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B', 2), hook(1, 'echo C', 2)]));
    const body = await openOnBAndRefuse(readAt(1, 'echo C'), readAt(0, 'echo B'));
    await screen.findByText('harness.hook.editor.staleBanner');
    await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleReload' }));

    // Then B is changed outside at 0/0 — the group still holds 2.
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B-outside', 2), hook(1, 'echo C', 2)]));
    refuseNextSave(readAt(0, 'echo B-outside'));
    fireEvent.change(body, { target: { value: 'echo B3' } });
    await screen.findByRole('button', { name: 'harness.hook.editor.staleReload' });
    expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();
  });

  it('the panel list showing B where it is in a smaller group (C deleted) updates the size: a later change of B in place is still B', async () => {
    const body = await openOnBAndRefuse(readAt(1, 'echo B'));
    await screen.findByText('harness.hook.editor.staleBanner');
    // C deleted outside; the panel refetched — B still at 0/1, now in a group of 2.
    act(() => {
      useHarnessHookStore.setState((s) => ({
        cardsByEvent: { ...s.cardsByEvent, PreToolUse: [hook(0, 'echo A', 2), hook(1, 'echo B', 2)] },
      }));
    });

    // Then B is changed outside in place.
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo A', 2), hook(1, 'echo B-outside', 2)]));
    refuseNextSave(readAt(1, 'echo B-outside'));
    fireEvent.change(body, { target: { value: 'echo B3' } });
    await waitFor(() => expect(mockedList).toHaveBeenCalledTimes(1));
    await screen.findByRole('button', { name: 'harness.hook.editor.staleReload' });
    expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();
  });
});
