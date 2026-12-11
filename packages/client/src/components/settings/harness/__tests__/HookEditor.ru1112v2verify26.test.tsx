/**
 * RU-11.1.2 v2 verify26 신규-A — HookEditor: "Overwrite" sends the refused save again (#10).
 * When that save was the Form/Raw switch's (verify25 신규-A), it writes the hook only: the
 * group matcher stays as it is on disk, and a matcher edited in the form stays there, unsaved,
 * for "Save matcher". A refused "Save raw JSON" still writes its matcher, as it did.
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

const mockedList = vi.mocked(listHooks);
const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedRoute = vi.mocked(routeToLocal);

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
    groupHookCount: 2,
    ...overrides,
  };
}

function readOf(card: HarnessHookCard): HarnessHookReadResponse {
  return {
    source: card,
    matcher: 'Write',
    config: { type: 'command', command: 'echo A' },
    raw: JSON.stringify({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A' }] }),
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  };
}

function written(mtime: string): HarnessHookUpdateResponse {
  return { success: true, mtime, version: `${mtime}-v` };
}

const siblings = () =>
  listOf([sampleCard(), sampleCard({ hookIndex: 1, config: { type: 'command', command: 'echo S' } })]);

const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'stale');
const secret = () => new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.claude/settings.json' });

async function openEditor() {
  const card = sampleCard();
  mockedRead.mockResolvedValue(readOf(card));
  mockedList.mockResolvedValue(siblings());
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={vi.fn()} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByDisplayValue('echo A');
}

const rawBox = () => screen.getByRole('textbox') as HTMLTextAreaElement;

function addAsyncInRaw() {
  const parsed = JSON.parse(rawBox().value) as { hooks: Array<Record<string, unknown>> };
  parsed.hooks[0] = { ...parsed.hooks[0], async: true };
  fireEvent.change(rawBox(), { target: { value: JSON.stringify(parsed) } });
}

function sentRaw(call: number): { matcher?: string; hooks: Array<Record<string, unknown>> } {
  const body = mockedUpdate.mock.calls[call][1] as { raw?: string };
  expect(typeof body.raw).toBe('string');
  return JSON.parse(body.raw!);
}

/** Form matcher `Bash` + "Only this hook" (unsaved) → Raw → `async: true` → Form. */
async function switchSaveWithUnsavedMatcher(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: 'Bash' } });
  await user.click(screen.getByLabelText('Only this hook (extract into its own group)'));
  await user.click(screen.getByRole('button', { name: 'Raw' }));
  addAsyncInRaw();
  await user.click(screen.getByRole('button', { name: 'Form' }));
  await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
}

const overwrite = () => screen.findByRole('button', { name: 'harness.hook.editor.staleOverwrite' });

describe('HookEditor — RU-11.1.2 v2 verify26 신규-A', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
    useHarnessHookStore.setState({
      cardsByEvent: siblings().cardsByEvent,
      lastProjectSlug: 'slug',
      load: vi.fn().mockResolvedValue(undefined),
    } as never);
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('"Overwrite" after a refused switch save writes the hook only, keeping the group matcher', async () => {
    await openEditor();
    const user = userEvent.setup();
    mockedUpdate.mockRejectedValueOnce(stale());
    await switchSaveWithUnsavedMatcher(user);
    expect(sentRaw(0).matcher).toBe('Write');

    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(await overwrite());
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(sentRaw(1)).toEqual({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A', async: true }] });
    expect(mockedUpdate.mock.calls[1][1]).not.toHaveProperty('splitFromGroup');

    // The matcher edit still waits in the form for "Save matcher" and its scope choice.
    expect(screen.getByDisplayValue('Bash')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(3));
    expect(mockedUpdate.mock.calls[2][1]).toMatchObject({ matcher: 'Bash', splitFromGroup: true, expectedMtime: 'm2' });
  });

  it('a bad-regex form matcher is not written by "Overwrite" of a refused switch save', async () => {
    await openEditor();
    const user = userEvent.setup();
    fireEvent.change(screen.getByDisplayValue('Write'), { target: { value: '(' } });
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    addAsyncInRaw();
    mockedUpdate.mockRejectedValueOnce(stale());
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(await overwrite());
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(sentRaw(1).matcher).toBe('Write');
  });

  it('"Overwrite" refused by the secret check moves the hook with the group matcher on disk', async () => {
    await openEditor();
    const user = userEvent.setup();
    mockedUpdate.mockRejectedValueOnce(stale());
    await switchSaveWithUnsavedMatcher(user);
    mockedUpdate.mockRejectedValueOnce(secret());
    await user.click(await overwrite());
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
    mockedRoute.mockResolvedValue({ ok: true } as never);
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    await waitFor(() => expect(mockedRoute).toHaveBeenCalledTimes(1));
    const payload = mockedRoute.mock.calls[0][0].payload as { hookRaw?: string };
    expect(JSON.parse(payload.hookRaw!)).toEqual({ matcher: 'Write', hooks: [{ type: 'command', command: 'echo A', async: true }] });
  });

  it('"Overwrite" after a switch save\'s move went stale still keeps the group matcher', async () => {
    await openEditor();
    const user = userEvent.setup();
    mockedUpdate.mockRejectedValueOnce(secret());
    await switchSaveWithUnsavedMatcher(user);
    await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull());
    mockedRoute.mockResolvedValue({ ok: false, reason: 'stale' } as never);
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(await overwrite());
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(sentRaw(1).matcher).toBe('Write');
    expect(mockedUpdate.mock.calls[1][1]).not.toHaveProperty('splitFromGroup');
  });

  it('"Overwrite" after a refused "Save raw JSON" still writes the Raw matcher', async () => {
    await openEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    fireEvent.change(rawBox(), {
      target: { value: JSON.stringify({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo A', async: true }] }) },
    });
    mockedUpdate.mockRejectedValueOnce(stale());
    await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(sentRaw(0).matcher).toBe('Bash');
    mockedUpdate.mockResolvedValue(written('m2'));
    await user.click(await overwrite());
    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(2));
    expect(sentRaw(1)).toEqual({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo A', async: true }] });
  });
});
