/**
 * RU-11.1.2 v2 #46 (verify24) — McpEditor: after "move to local" puts the server with its
 * secret into this project's local entry, the editor bound to the shared `.mcp.json` closes —
 * like the hook move — and sends no change still waiting out the debounce to the shared
 * source. A failed move keeps the editor open with its error line.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { HarnessMcpCard, HarnessMcpReadResponse } from '@hammoc/shared';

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

vi.mock('@uiw/react-codemirror', () => ({
  default: ({ value, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="cm-mock" value={value} onChange={(e) => onChange?.(e.target.value)} />
  ),
}));

vi.mock('@codemirror/lang-json', () => ({
  json: () => ({ extension: 'json-mock' }),
}));

vi.mock('../../../../services/api/harnessMcpsApi', () => ({
  listMcps: vi.fn(),
  copyMcp: vi.fn(),
  readMcp: vi.fn(),
  updateMcp: vi.fn(),
  deleteMcp: vi.fn(),
}));

vi.mock('../../../../services/secretOnSharedRouter', () => ({
  getActionLabelKey: () => 'harness.tools.secretOnShared.action.routeToLocalMcp',
  routeToLocal: vi.fn(),
  appendGitignorePattern: vi.fn(),
  describeSiblingNotIgnorable: () => ({ key: 'siblingNotIgnorable', params: {} }),
  REQUIRED_LOCAL_PATTERN: '**/.claude/**/*.local.*',
}));

import { listMcps, readMcp, updateMcp } from '../../../../services/api/harnessMcpsApi';
import { routeToLocal } from '../../../../services/secretOnSharedRouter';
import { ApiError } from '../../../../services/api/client';
import { useHarnessMcpStore } from '../../../../stores/harnessMcpStore';
import { useSecretOnSharedDialogStore } from '../../../../stores/secretOnSharedDialogStore';
import { McpEditor } from '../McpEditor';

const mockedRead = vi.mocked(readMcp);
const mockedUpdate = vi.mocked(updateMcp);
const mockedList = vi.mocked(listMcps);
const mockedRoute = vi.mocked(routeToLocal);

const sharedCard: HarnessMcpCard = {
  name: 'beta',
  activeType: 'stdio',
  enabled: true,
  activeScope: 'project',
  sources: [{
    scope: 'project',
    projectSlug: 'slug',
    absoluteFile: '/p/.mcp.json',
    sourceFileKind: 'mcp.json',
    config: { command: 'echo' },
    mtime: 'm1',
    version: 'v1',
    disabledByBackup: false,
  }],
};

const sharedRead: HarnessMcpReadResponse = {
  source: { scope: 'project', projectSlug: 'slug', absoluteFile: '/p/.mcp.json', sourceFileKind: 'mcp.json' },
  config: { command: 'echo' },
  raw: JSON.stringify({ command: 'echo' }, null, 2),
  mtime: 'm1',
  version: 'v1',
  disabledByBackup: false,
};

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

/** Opens the shared server's editor; its first save is refused for a secret and the dialog opens. */
async function openAndBlock() {
  mockedRead.mockResolvedValue(sharedRead);
  mockedUpdate.mockRejectedValue(
    new ApiError(409, 'HARNESS_SECRET_ON_SHARED', 'blocked', { relativePath: '.mcp.json', paths: ['env.TOKEN'] }),
  );
  const onClose = vi.fn();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<McpEditor card={sharedCard} projectSlug="slug" onClose={onClose} />);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
  const command = await screen.findByLabelText('harness.mcp.editor.command');
  fireEvent.change(command, { target: { value: 'echo2' } });
  await waitFor(() => expect(useSecretOnSharedDialogStore.getState().payload).not.toBeNull(), { timeout: 1500 });
  expect(mockedUpdate).toHaveBeenCalledTimes(1);
  return { onClose, view, command };
}

describe('McpEditor — RU-11.1.2 v2 verify24 #46', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useHarnessMcpStore.getState().reset();
    useSecretOnSharedDialogStore.getState().close();
    mockedList.mockResolvedValue({ cards: [], malformed: [], userFileKind: 'claude.json', disableStrategy: 'backup' });
  });

  it('a successful move reloads the list and closes the editor; no save goes to the shared source after it', async () => {
    const { onClose, view, command } = await openAndBlock();
    // A change typed while the dialog is up waits out the debounce — the move drops it.
    fireEvent.change(command, { target: { value: 'echo3' } });
    mockedRoute.mockResolvedValue({ ok: true });
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockedRoute).toHaveBeenCalledWith(expect.objectContaining({ domain: 'mcp', projectSlug: 'slug' }));
    expect(mockedList).toHaveBeenCalled();
    view.unmount();
    await pause(500);
    expect(mockedUpdate).toHaveBeenCalledTimes(1);
  });

  it('a failed move (apiError) keeps the editor open with the error line', async () => {
    const { onClose } = await openAndBlock();
    mockedRoute.mockResolvedValue({ ok: false, reason: 'apiError' } as never);
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    await screen.findByText('harness.tools.secretOnShared.routing.apiErrorToast');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a failed move (siblingNotIgnorable) keeps the editor open with the error line', async () => {
    const { onClose } = await openAndBlock();
    mockedRoute.mockResolvedValue({
      ok: false,
      reason: 'siblingNotIgnorable',
      siblingRelativePath: '.claude/settings.local.json',
      cause: 'trackedByGit',
    } as never);
    await act(async () => {
      useSecretOnSharedDialogStore.getState().payload!.onMoveToLocal();
    });
    await screen.findByText('siblingNotIgnorable');
    expect(onClose).not.toHaveBeenCalled();
  });
});
