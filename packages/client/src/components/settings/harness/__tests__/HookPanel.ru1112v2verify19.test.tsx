/**
 * RU-11.1.2 v2 #42 (verify19 신규-B) — HookPanel: a toggle refused because a settings file is one
 * the engine skips leaves "rewrite it first"; once "Rewrite in the engine's format" succeeds that
 * notice goes. A failed rewrite, a notice for another reason and a background re-read leave it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  HARNESS_HOOK_EVENTS,
  type HarnessEngineSkippedFile,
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

vi.mock('../../../../services/api/harnessEngineJsonApi', () => ({
  normalizeEngineJson: vi.fn(),
}));

import { listHooks, updateHook } from '../../../../services/api/harnessHooksApi';
import { normalizeEngineJson } from '../../../../services/api/harnessEngineJsonApi';
import { ApiError } from '../../../../services/api/client';
import { useHarnessHookStore } from '../../../../stores/harnessHookStore';
import { HookPanel } from '../HookPanel';

const hook: HarnessHookCard = {
  scope: 'project',
  absoluteFile: '/tmp/.claude/settings.json',
  projectSlug: 'slug',
  event: 'PreToolUse',
  groupIndex: 0,
  hookIndex: 0,
  disabledByBackup: false,
  config: { type: 'command', command: 'echo hi' },
  mtime: 'm1',
  enabled: true,
};

const skipped: HarnessEngineSkippedFile = {
  target: 'project-settings',
  projectSlug: 'slug',
  absoluteFile: '/tmp/.claude/settings.json',
  mtime: 'm1',
  version: 'v1',
};

function listOf(): HarnessHookListResponse {
  const cardsByEvent = Object.fromEntries(
    HARNESS_HOOK_EVENTS.map((e) => [e, [] as HarnessHookCard[]]),
  ) as HarnessHookListResponse['cardsByEvent'];
  cardsByEvent.PreToolUse.push(hook);
  return { cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {}, engineSkipped: [skipped] };
}

async function renderPanel() {
  vi.mocked(listHooks).mockResolvedValue(listOf());
  await act(async () => {
    render(<MemoryRouter><HookPanel projectSlug="slug" /></MemoryRouter>);
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
  });
  await waitFor(() => expect(useHarnessHookStore.getState().isLoading).toBe(false));
}

async function refuseToggle(err: Error) {
  vi.mocked(updateHook).mockRejectedValueOnce(err);
  await act(async () => {
    await useHarnessHookStore.getState().toggleEnabled(hook, false).catch(() => undefined);
  });
  expect(screen.getByTestId('hook-panel-error')).toHaveTextContent(err.message);
}

async function rewrite() {
  const reads = vi.mocked(listHooks).mock.calls.length;
  fireEvent.click(screen.getByTestId('engine-skipped-normalize'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'harness.engineJson.action' }));
  await waitFor(() => expect(vi.mocked(listHooks).mock.calls.length).toBeGreaterThan(reads));
}

describe('HookPanel — RU-11.1.2 v2 verify19 #42', () => {
  const unreadable = () => new ApiError(409, 'HARNESS_ENGINE_UNREADABLE', 'rewrite .claude/settings.json first');

  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
  });
  afterEach(() => {
    useHarnessHookStore.getState().reset();
  });

  it('a successful rewrite removes the "rewrite it first" notice; a background re-read did not', async () => {
    vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
    await renderPanel();
    await refuseToggle(unreadable());

    await act(async () => {
      await useHarnessHookStore.getState().load('slug');
    });
    expect(screen.getByTestId('hook-panel-error')).toBeInTheDocument();

    await rewrite();
    await waitFor(() => expect(screen.queryByTestId('hook-panel-error')).toBeNull());
  });

  it('a failed rewrite leaves the notice', async () => {
    vi.mocked(normalizeEngineJson).mockRejectedValueOnce(new Error('changed on disk'));
    await renderPanel();
    await refuseToggle(unreadable());
    await rewrite();
    expect(screen.getByTestId('hook-panel-error')).toHaveTextContent('rewrite .claude/settings.json first');
  });

  it('a notice for another reason stays after a successful rewrite', async () => {
    vi.mocked(normalizeEngineJson).mockResolvedValueOnce({ success: true, changed: true, mtime: 'm2', version: 'v2' });
    await renderPanel();
    await refuseToggle(new ApiError(404, 'HARNESS_NOT_FOUND', 'hook moved'));
    await rewrite();
    expect(screen.getByTestId('hook-panel-error')).toHaveTextContent('hook moved');
  });
});
