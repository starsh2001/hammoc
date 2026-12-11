/**
 * RU-11.1.2 v2 #25 (owner answer ⓐ, verify8) — HookEditor: "Delete hook" (Story 28.3/28.4
 * AC1(d)). The delete asks first, goes to the file the hook lives in (a turned-off hook's
 * backup included) with the generation last read, drops a change still waiting out the
 * debounce, shows the "next message" banner and closes; a STALE delete keeps the editor open.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessHookCard, HarnessHookReadResponse } from '@hammoc/shared';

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
    event: 'Stop',
    groupIndex: 1,
    hookIndex: 0,
    disabledByBackup: false,
    config: { type: 'command', command: 'echo A' },
    mtime: 'm1',
    version: 'v1',
    enabled: true,
    ...overrides,
  };
}

function readOf(card: HarnessHookCard): HarnessHookReadResponse {
  return {
    source: card,
    config: card.config,
    raw: JSON.stringify({ hooks: [card.config] }),
    mtime: card.mtime,
    version: card.version,
    disabledByBackup: card.disabledByBackup,
  };
}

async function openEditor(card = sampleCard()) {
  mockedRead.mockResolvedValue(readOf(card));
  const onClose = vi.fn();
  await act(async () => {
    render(<HookEditor card={card} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const body = await screen.findByDisplayValue('echo A');
  return { onClose, body };
}

describe('HookEditor — RU-11.1.2 v2 #25 delete', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessHookStore.getState().reset();
    mockedList.mockResolvedValue({
      cardsByEvent: { PreToolUse: [], PostToolUse: [], Stop: [], SubagentStop: [], UserPromptSubmit: [], Notification: [], SessionStart: [], SessionEnd: [], PreCompact: [] } as never,
      malformed: [],
      promptTypeSupport: 'supported',
      backupMtimeByScope: {},
    });
  });

  it('asks first, then deletes the hook where it lives and closes with the banner', async () => {
    const { onClose } = await openEditor();
    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByTestId('hook-editor-delete'));
    expect(screen.getByText('harness.hook.editor.delete.confirm')).toBeInTheDocument();
    expect(mockedDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'harness.hook.editor.delete.submit' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedDelete).toHaveBeenCalledTimes(1);
    expect(mockedDelete).toHaveBeenCalledWith({
      scope: 'project', projectSlug: 'slug', event: 'Stop', groupIndex: 1, hookIndex: 0,
      expectedMtime: 'm1', expectedVersion: 'v1',
    });
    expect(useHarnessHookStore.getState().bannerVisible).toBe(true);
  });

  it('cancel deletes nothing', async () => {
    const { onClose } = await openEditor();
    fireEvent.click(screen.getByTestId('hook-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'button.cancel' }));
    expect(screen.queryByText('harness.hook.editor.delete.confirm')).not.toBeInTheDocument();
    expect(mockedDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a turned-off hook is deleted from its backup', async () => {
    const off = sampleCard({ disabledByBackup: true, enabled: false, absoluteFile: '/tmp/.claude/hooks.disabled.json', groupIndex: 0 });
    const { onClose } = await openEditor(off);
    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByTestId('hook-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'harness.hook.editor.delete.submit' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedDelete).toHaveBeenCalledWith(expect.objectContaining({ groupIndex: 0, disabledByBackup: true }));
  });

  it('a change still waiting out the debounce is dropped, not sent after the delete', async () => {
    const { onClose, body } = await openEditor();
    mockedDelete.mockResolvedValue({ success: true });
    fireEvent.change(body, { target: { value: 'echo B' } });
    fireEvent.click(screen.getByTestId('hook-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'harness.hook.editor.delete.submit' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await act(() => new Promise<void>((r) => setTimeout(r, 500)));
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('a STALE delete keeps the editor open and shows the disk version', async () => {
    const { onClose } = await openEditor();
    mockedDelete.mockRejectedValue(new ApiError(409, 'HARNESS_STALE_WRITE', 'file changed on disk'));
    fireEvent.click(screen.getByTestId('hook-editor-delete'));
    fireEvent.click(screen.getByRole('button', { name: 'harness.hook.editor.delete.submit' }));
    await screen.findByText('harness.hook.editor.staleBanner');
    expect(onClose).not.toHaveBeenCalled();
    expect(useHarnessHookStore.getState().bannerVisible).toBe(false);
  });

  it('a plugin hook offers no delete', async () => {
    await openEditor(sampleCard({ scope: 'plugin', pluginKey: 'p@m', projectSlug: undefined }));
    expect(screen.queryByTestId('hook-editor-delete')).not.toBeInTheDocument();
  });
});
