/**
 * RU-11.1.2 v2 #33 (verify13 신규-A) — HookEditor: a change notice for the file that arrives
 * while the conflict banner is up refreshes the disk version only. It no longer wipes which
 * save the disk refused, so "Overwrite" still sends that save (the matcher, the raw text) and
 * not the form's config. A refused delete starts with no refused save.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  HarnessExternalChangeEvent,
  HarnessHookCard,
  HarnessHookListResponse,
  HarnessHookReadResponse,
  HarnessHookUpdateResponse,
} from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';

// The editor's change-notice subscription, so a test can deliver a notice.
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, Set<(p: unknown) => void>>() }));
vi.mock('../../../../services/socket', () => ({
  getSocket: () => ({
    emit: vi.fn(),
    on: (name: string, fn: (p: unknown) => void) => {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(fn);
    },
    off: (name: string, fn: (p: unknown) => void) => {
      handlers.get(name)?.delete(fn);
    },
  }),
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

import { deleteHook, listHooks, readHook, updateHook } from '../../../../services/api/harnessHooksApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookEditor } from '../HookEditor';

const mockedRead = vi.mocked(readHook);
const mockedUpdate = vi.mocked(updateHook);
const mockedDelete = vi.mocked(deleteHook);
const mockedList = vi.mocked(listHooks);

function sampleCard(overrides: Partial<HarnessHookCard> = {}): HarnessHookCard {
  return {
    scope: 'project',
    absoluteFile: '/tmp/.claude/settings.json',
    projectSlug: 'slug',
    event: 'PreToolUse',
    groupIndex: 0,
    hookIndex: 0,
    disabledByBackup: false,
    matcher: 'Bash',
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function readOf(mtime: string): HarnessHookReadResponse {
  const card = sampleCard({ mtime });
  return {
    source: card,
    matcher: 'Bash',
    config: card.config,
    raw: JSON.stringify({ matcher: 'Bash', hooks: [card.config] }),
    mtime,
    version: `${mtime}-v`,
    disabledByBackup: false,
  };
}

function listOf(cards: HarnessHookCard[]): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]])) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse = cards;
  return { cardsByEvent, malformed: [], promptTypeSupport: 'supported', backupMtimeByScope: {} };
}

const written = (mtime: string): HarnessHookUpdateResponse => ({ success: true, mtime, version: `${mtime}-v` });
const stale = () => new ApiError(409, 'HARNESS_STALE_WRITE', 'stale');

async function openEditor() {
  mockedRead.mockResolvedValue(readOf('m1'));
  await act(async () => {
    render(<HookEditor card={sampleCard()} projectSlug="slug" onClose={() => {}} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await screen.findByDisplayValue('echo A');
}

/** A change notice for the editor's file, written at `mtime` — as the file watcher sends it. */
async function notifyChange(mtime: string) {
  mockedRead.mockResolvedValue(readOf(mtime));
  const payload: HarnessExternalChangeEvent = {
    scope: 'project',
    projectSlug: 'slug',
    path: '.claude/settings.json',
    type: 'modified',
    mtime,
  };
  const reads = mockedRead.mock.calls.length;
  await act(async () => {
    for (const fn of handlers.get('harness:external-change') ?? []) fn(payload);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(mockedRead.mock.calls.length).toBe(reads + 1));
}

async function overwrite(diskMtime: string) {
  mockedList.mockResolvedValueOnce(listOf([sampleCard({ mtime: diskMtime, version: `${diskMtime}-v` })]));
  mockedUpdate.mockResolvedValueOnce(written('m9'));
  const calls = mockedUpdate.mock.calls.length;
  await userEvent.setup().click(screen.getByRole('button', { name: 'harness.hook.editor.staleOverwrite' }));
  await waitFor(() => expect(mockedUpdate.mock.calls.length).toBe(calls + 1));
  return mockedUpdate.mock.calls[calls][1];
}

describe('HookEditor — RU-11.1.2 v2 #33 (verify13): a late change notice keeps the refused save', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    handlers.clear();
    useHarnessHookStore.getState().reset();
  });

  it('a refused matcher save, then the notice of the outside write: "Overwrite" sends the matcher, not the config', async () => {
    await openEditor();
    fireEvent.change(screen.getByDisplayValue('Bash'), { target: { value: 'BashX' } });
    mockedUpdate.mockRejectedValueOnce(stale());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save matcher' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    await notifyChange('m5');
    const body = await overwrite('m5');
    expect(body).toMatchObject({ matcher: 'BashX', expectedMtime: 'm5' });
    expect(body).not.toHaveProperty('config');
  });

  it('two notices while the banner is up: "Overwrite" still sends the matcher', async () => {
    await openEditor();
    fireEvent.change(screen.getByDisplayValue('Bash'), { target: { value: 'BashX' } });
    mockedUpdate.mockRejectedValueOnce(stale());
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save matcher' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    await notifyChange('m5');
    await notifyChange('m6');
    const body = await overwrite('m6');
    expect(body).toMatchObject({ matcher: 'BashX', expectedMtime: 'm6' });
    expect(body).not.toHaveProperty('config');
  });

  it('a refused raw save, back to Form, then the notice: "Overwrite" sends the raw text', async () => {
    await openEditor();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Raw' }));
    const rawText = JSON.stringify({ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo R' }] });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: rawText } });
    mockedUpdate.mockRejectedValueOnce(stale());
    await user.click(screen.getByRole('button', { name: 'Save raw JSON' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    await user.click(screen.getByRole('button', { name: 'Form' }));
    await notifyChange('m5');
    const body = await overwrite('m5');
    expect(body).toEqual({ raw: rawText, expectedMtime: 'm5', expectedVersion: 'm5-v' });
  });

  it('a refused delete after a refused matcher save does not hand "Overwrite" the matcher', async () => {
    await openEditor();
    const user = userEvent.setup();
    fireEvent.change(screen.getByDisplayValue('Bash'), { target: { value: 'BashX' } });
    mockedUpdate.mockRejectedValueOnce(stale());
    await user.click(screen.getByRole('button', { name: 'Save matcher' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    mockedDelete.mockRejectedValueOnce(stale());
    await user.click(screen.getByTestId('hook-editor-delete'));
    await user.click(screen.getByRole('button', { name: 'harness.hook.editor.delete.submit' }));
    await waitFor(() => expect(mockedDelete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockedRead.mock.calls.length).toBeGreaterThanOrEqual(3));
    const body = await overwrite('m5');
    expect(body).not.toHaveProperty('matcher');
    expect(body).toHaveProperty('config');
  });
});
