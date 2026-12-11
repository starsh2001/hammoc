/**
 * RU-11.1.2 v2 #44 (verify21 신규-A) — HookEditor: the disk version read for the conflict banner is the
 * hook being edited. A read of its old position that answers with another hook (an earlier hook of
 * the group was deleted outside) finds the edited hook again by content; a hook changed in place
 * is still shown as the disk version; two hooks matching it leave no single target.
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

function readOf(card: HarnessHookCard, command = 'echo A'): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: { type: 'command', command },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command }] }),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

function written(mtime: string, extra: Partial<HarnessHookUpdateResponse> = {}): HarnessHookUpdateResponse {
  return { success: true, mtime, version: `${mtime}-v`, ...extra };
}

// Group [A, B, C] with B (0/1) open. `hook` is a hook of that group as the list now has it.
const hook = (hookIndex: number, command: string) =>
  sampleCard({ hookIndex, config: { type: 'command', command }, mtime: 'm5', version: 'v5' });
const readAt = (hookIndex: number, command: string): HarnessHookReadResponse =>
  ({ ...readOf(hook(hookIndex, command), command), mtime: 'm5', version: 'v5' });

/** Opens B, then has its next auto-save refused; `reads` answer the disk reads that follow. */
async function openOnBAndRefuse(...reads: HarnessHookReadResponse[]) {
  const card = sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo B' } });
  mockedRead.mockResolvedValueOnce(readOf(card, 'echo B'));
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const body = await screen.findByDisplayValue('echo B');
  mockedUpdate.mockRejectedValueOnce(new ApiError(409, 'HARNESS_STALE_WRITE', 'stale'));
  for (const r of reads) mockedRead.mockResolvedValueOnce(r);
  fireEvent.change(body, { target: { value: 'echo B2' } });
  return body;
}

describe('HookEditor — RU-11.1.2 v2 verify21 #44', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('A deleted outside, C now at the old position of B: the banner shows B (now 0), and the save after "Reload" goes to 0 — C is untouched', async () => {
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B'), hook(1, 'echo C')]));
    const body = await openOnBAndRefuse(readAt(1, 'echo C'), readAt(0, 'echo B'));
    await screen.findByText('harness.hook.editor.staleBanner');
    expect(mockedRead.mock.calls.at(-1)![0]).toMatchObject({ groupIndex: 0, hookIndex: 0 });
    expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleReload' }));
    expect(screen.getByDisplayValue('echo B')).toBeTruthy();
    mockedUpdate.mockResolvedValueOnce(written('m9'));
    fireEvent.change(body, { target: { value: 'echo B3' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 0, hookIndex: 0 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ config: { command: 'echo B3' }, expectedMtime: 'm5' });
  });

  it('B itself changed outside at its position: the banner shows that version, and "Reload" loads it there', async () => {
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo A'), hook(1, 'echo B-outside'), hook(2, 'echo C')]));
    const body = await openOnBAndRefuse(readAt(1, 'echo B-outside'));
    await screen.findByText('harness.hook.editor.staleBanner');
    expect(screen.queryByText('harness.hook.editor.staleTargetMissing')).toBeNull();

    await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleReload' }));
    expect(screen.getByDisplayValue('echo B-outside')).toBeTruthy();
    mockedUpdate.mockResolvedValueOnce(written('m9'));
    fireEvent.change(body, { target: { value: 'echo B3' } });
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(mockedUpdate.mock.calls[1][0]).toMatchObject({ groupIndex: 0, hookIndex: 1 });
    expect(mockedUpdate.mock.calls[1][1]).toMatchObject({ expectedMtime: 'm5' });
  });

  it('another hook at the old position of B and two hooks now match B: no single target — nothing to reload', async () => {
    mockedList.mockResolvedValueOnce(listOf([hook(0, 'echo B'), hook(1, 'echo C'), hook(2, 'echo B')]));
    await openOnBAndRefuse(readAt(1, 'echo C'));
    await screen.findByText('harness.hook.editor.staleTargetMissing');
    expect(screen.queryByRole('button', { name: 'harness.hook.editor.staleReload' })).toBeNull();
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('the position still holds B unchanged: no search by content', async () => {
    await openOnBAndRefuse(readAt(1, 'echo B'));
    await screen.findByText('harness.hook.editor.staleBanner');
    expect(mockedList).not.toHaveBeenCalled();
  });
});
